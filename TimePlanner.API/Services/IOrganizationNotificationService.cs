using TimePlanner.API.DTOs.Organizations;
using TimePlanner.API.DTOs;

namespace TimePlanner.API.Services;

/// <summary>
/// The real-time events of docs/plans/organizations-phase3.md §3. Handlers call these only after their changes are
/// committed. Besides sending, the implementation keeps the hub groups in step with memberships (join, role change,
/// leave, removal, organization delete).
/// </summary>
public interface IOrganizationNotificationService
{
    // Task events: the organization's Owners/Admins plus the non-admin active members among the current and previous
    // assignees (Hubs.OrgTaskAudience). Payloads have capabilities null.
    Task TaskCreated(Guid organizationId, TaskItemDto task);

    /// <param name="previousAssigneeIds">Assignees before the change (so a removed assignee can drop the task).</param>
    Task TaskUpdated(Guid organizationId, TaskItemDto task, IReadOnlyCollection<Guid> previousAssigneeIds);

    /// <param name="assigneeIds">The deleted task's assignees.</param>
    Task TaskDeleted(Guid organizationId, Guid taskId, IReadOnlyCollection<Guid> assigneeIds);

    // Board, organization and member events: every member of the organization.
    Task IssueCreated(Guid organizationId, IssueDto issue);
    Task IssueUpdated(Guid organizationId, IssueDto issue);
    Task IssueDeleted(Guid organizationId, Guid panelId, Guid issueId);
    Task IssueMoved(Guid organizationId, Guid issueId, Guid oldPanelId, Guid newPanelId);

    Task PanelCreated(Guid organizationId, IssuePanelDto panel);
    Task PanelUpdated(Guid organizationId, IssuePanelDto panel);
    Task PanelDeleted(Guid organizationId, Guid panelId);

    Task OrganizationUpdated(Guid organizationId, OrganizationDto organization);

    /// <param name="memberUserIds">Everyone who had a membership (their connections leave the groups afterwards).</param>
    Task OrganizationDeleted(Guid organizationId, IReadOnlyCollection<Guid> memberUserIds);

    /// <summary>Then adds the member's connections to the organization's groups.</summary>
    Task MemberJoined(Guid organizationId, OrganizationMembershipDto membership);

    /// <summary>Then removes the member's connections from the organization's groups.</summary>
    Task MemberLeft(Guid organizationId, Guid leftUserId);

    /// <summary>Then removes the member's connections from the organization's groups.</summary>
    Task MemberRemoved(Guid organizationId, Guid removedUserId, bool tasksDeleted);

    /// <summary>Then moves the member's connections into or out of the admins group.</summary>
    Task MemberRoleUpdated(Guid organizationId, Guid memberUserId, string newRole);

    Task MemberSettingsUpdated(Guid organizationId, OrganizationMembershipDto membership);
    Task OwnershipTransferred(Guid organizationId, Guid newOwnerId, Guid oldOwnerId);

    /// <summary>The organization's pending invitations changed (invite, rescind, accept, decline): Owners/Admins refetch.</summary>
    Task InvitationsChanged(Guid organizationId);

    /// <summary>An invitation to <paramref name="invitedEmail"/> changed: that account (if one exists) refetches its inbox.</summary>
    Task MyInvitationsChanged(string invitedEmail);
}
