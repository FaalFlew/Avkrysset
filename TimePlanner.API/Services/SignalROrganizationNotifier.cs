using Microsoft.AspNetCore.SignalR;
using Microsoft.EntityFrameworkCore;
using TimePlanner.API.Data;
using TimePlanner.API.DTOs;
using TimePlanner.API.DTOs.Organizations;
using TimePlanner.API.Hubs;
using TimePlanner.API.Utilities;

namespace TimePlanner.API.Services;

/// <summary>
/// Sends the §3 events through <see cref="OrganizationHub"/> and keeps its groups in step with memberships, always
/// AFTER sending: a member who leaves or is removed still gets that event, then stops getting the organization's.
/// Payloads are camelCase with UTC 'Z' instants (Program.cs registers the converter for SignalR).
/// </summary>
public class SignalROrganizationNotifier : IOrganizationNotificationService
{
    private readonly IHubContext<OrganizationHub> _hubContext;
    private readonly HubConnectionRegistry _registry;
    private readonly ApplicationDbContext _context;

    public SignalROrganizationNotifier(IHubContext<OrganizationHub> hubContext, HubConnectionRegistry registry, ApplicationDbContext context)
    {
        _hubContext = hubContext;
        _registry = registry;
        _context = context;
    }

    private Task ToOrganization(Guid organizationId, string method, object payload) =>
        _hubContext.Clients.Group(OrganizationHub.GroupName(organizationId)).SendAsync(method, payload);

    private Task ToAdmins(Guid organizationId, string method, object payload) =>
        _hubContext.Clients.Group(OrganizationHub.AdminsGroupName(organizationId)).SendAsync(method, payload);

    // --- Tasks: admins + participating members only (decision Q6) ---

    public Task TaskCreated(Guid organizationId, TaskItemDto task) =>
        ToTaskAudience(organizationId, "TaskCreated", task, AssigneeIds(task), Array.Empty<Guid>());

    public Task TaskUpdated(Guid organizationId, TaskItemDto task, IReadOnlyCollection<Guid> previousAssigneeIds) =>
        ToTaskAudience(organizationId, "TaskUpdated", task, AssigneeIds(task), previousAssigneeIds);

    public Task TaskDeleted(Guid organizationId, Guid taskId, IReadOnlyCollection<Guid> assigneeIds) =>
        ToTaskAudience(organizationId, "TaskDeleted", new { organizationId, taskId }, assigneeIds, Array.Empty<Guid>());

    private async Task ToTaskAudience(
        Guid organizationId, string method, object payload, IReadOnlyCollection<Guid> current, IReadOnlyCollection<Guid> previous)
    {
        var userIds = current.Concat(previous).Distinct().ToList();
        var memberships = userIds.Count == 0
            ? new Dictionary<Guid, OrgTaskAudience.Membership>()
            : (await _context.OrganizationMemberships
                    .AsNoTracking()
                    .Where(m => m.OrganizationId == organizationId && userIds.Contains(m.UserId))
                    .Select(m => new { m.UserId, m.Role, m.Status })
                    .ToListAsync())
                .ToDictionary(m => m.UserId, m => new OrgTaskAudience.Membership(m.Role, m.Status));

        await ToAdmins(organizationId, method, payload);

        var participants = OrgTaskAudience.Participants(current, previous, memberships);
        if (participants.Count > 0)
        {
            await _hubContext.Clients.Users(participants.Select(id => id.ToString()).ToList()).SendAsync(method, payload);
        }
    }

    private static Guid[] AssigneeIds(TaskItemDto task) => task.Assignees.Select(a => a.UserId).ToArray();

    // --- Board ---

    public Task IssueCreated(Guid organizationId, IssueDto issue) => ToOrganization(organizationId, "IssueCreated", issue);

    public Task IssueUpdated(Guid organizationId, IssueDto issue) => ToOrganization(organizationId, "IssueUpdated", issue);

    public Task IssueDeleted(Guid organizationId, Guid panelId, Guid issueId) =>
        ToOrganization(organizationId, "IssueDeleted", new { organizationId, panelId, issueId });

    public Task IssueMoved(Guid organizationId, Guid issueId, Guid oldPanelId, Guid newPanelId) =>
        ToOrganization(organizationId, "IssueMoved", new { organizationId, issueId, oldPanelId, newPanelId });

    public Task PanelCreated(Guid organizationId, IssuePanelDto panel) => ToOrganization(organizationId, "PanelCreated", panel);

    public Task PanelUpdated(Guid organizationId, IssuePanelDto panel) => ToOrganization(organizationId, "PanelUpdated", panel);

    public Task PanelDeleted(Guid organizationId, Guid panelId) =>
        ToOrganization(organizationId, "PanelDeleted", new { organizationId, panelId });

    // --- Organization ---

    public Task OrganizationUpdated(Guid organizationId, OrganizationDto organization) =>
        ToOrganization(organizationId, "OrganizationUpdated", organization);

    public async Task OrganizationDeleted(Guid organizationId, IReadOnlyCollection<Guid> memberUserIds)
    {
        await ToOrganization(organizationId, "OrganizationDeleted", new { organizationId });
        foreach (var userId in memberUserIds.Distinct())
        {
            await LeaveGroupsAsync(organizationId, userId);
        }
    }

    // --- Members (send first, then move the member's connections) ---

    public async Task MemberJoined(Guid organizationId, OrganizationMembershipDto membership)
    {
        await ToOrganization(organizationId, "MemberJoined", membership);
        await JoinGroupsAsync(organizationId, membership.UserId, membership.Role);
    }

    public async Task MemberLeft(Guid organizationId, Guid leftUserId)
    {
        await ToOrganization(organizationId, "MemberLeft", new { organizationId, leftUserId });
        await LeaveGroupsAsync(organizationId, leftUserId);
    }

    public async Task MemberRemoved(Guid organizationId, Guid removedUserId, bool tasksDeleted)
    {
        await ToOrganization(organizationId, "MemberRemoved", new { organizationId, removedUserId, tasksDeleted });
        await LeaveGroupsAsync(organizationId, removedUserId);
    }

    public async Task MemberRoleUpdated(Guid organizationId, Guid memberUserId, string newRole)
    {
        await ToOrganization(organizationId, "MemberRoleUpdated", new { organizationId, memberUserId, newRole });
        await JoinGroupsAsync(organizationId, memberUserId, newRole);
    }

    public Task MemberSettingsUpdated(Guid organizationId, OrganizationMembershipDto membership) =>
        ToOrganization(organizationId, "MemberSettingsUpdated", membership);

    public Task OwnershipTransferred(Guid organizationId, Guid newOwnerId, Guid oldOwnerId) =>
        ToOrganization(organizationId, "OwnershipTransferred", new { organizationId, newOwnerId, oldOwnerId });

    // --- Invitations ---

    public Task InvitationsChanged(Guid organizationId) =>
        ToAdmins(organizationId, "InvitationsChanged", new { organizationId });

    public async Task MyInvitationsChanged(string invitedEmail)
    {
        var userId = await _context.Users
            .AsNoTracking()
            .Where(u => u.Email == invitedEmail)
            .Select(u => (Guid?)u.Id)
            .FirstOrDefaultAsync();

        if (userId is Guid id)
        {
            await _hubContext.Clients.User(id.ToString()).SendAsync("MyInvitationsChanged", new { });
        }
    }

    // --- Group upkeep ---

    private async Task JoinGroupsAsync(Guid organizationId, Guid userId, string role)
    {
        var isAdmin = AuthorizationExtensions.IsAdminOrOwnerRole(role);
        foreach (var connectionId in _registry.ConnectionsOf(userId))
        {
            await _hubContext.Groups.AddToGroupAsync(connectionId, OrganizationHub.GroupName(organizationId));
            if (isAdmin)
            {
                await _hubContext.Groups.AddToGroupAsync(connectionId, OrganizationHub.AdminsGroupName(organizationId));
            }
            else
            {
                await _hubContext.Groups.RemoveFromGroupAsync(connectionId, OrganizationHub.AdminsGroupName(organizationId));
            }
        }
    }

    private async Task LeaveGroupsAsync(Guid organizationId, Guid userId)
    {
        foreach (var connectionId in _registry.ConnectionsOf(userId))
        {
            await _hubContext.Groups.RemoveFromGroupAsync(connectionId, OrganizationHub.GroupName(organizationId));
            await _hubContext.Groups.RemoveFromGroupAsync(connectionId, OrganizationHub.AdminsGroupName(organizationId));
        }
    }
}
