using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.SignalR;
using Microsoft.EntityFrameworkCore;
using TimePlanner.API.Data;
using TimePlanner.API.Models.Organization;
using TimePlanner.API.Utilities;

namespace TimePlanner.API.Hubs;

/// <summary>
/// Result of <see cref="OrganizationHub.Subscribe"/>. <see cref="Role"/> is null when the caller is not (or no longer)
/// an active member — an expected answer, not an error (nothing is logged); <see cref="OrganizationId"/> is null when
/// the id wasn't a GUID.
/// </summary>
public sealed record HubSubscription(Guid? OrganizationId, string? Role);

/// <summary>
/// Real-time organization events (docs/plans/organizations-phase3.md §3). Browsers pass the access token as
/// ?access_token= (read only for /hubs paths, Program.cs). Group membership comes from the DATABASE, not from token
/// claims, so it is current: on connect the connection joins "org:{id}" for each active membership and
/// "org:{id}:admins" when the role is Owner/Admin; the notifier moves connections when memberships change.
/// </summary>
[Authorize]
public class OrganizationHub : Hub
{
    public const string Path = "/hubs/organization";

    private readonly ApplicationDbContext _context;
    private readonly HubConnectionRegistry _registry;

    public OrganizationHub(ApplicationDbContext context, HubConnectionRegistry registry)
    {
        _context = context;
        _registry = registry;
    }

    public static string GroupName(Guid organizationId) => $"org:{organizationId}";
    public static string AdminsGroupName(Guid organizationId) => $"org:{organizationId}:admins";

    public override async Task OnConnectedAsync()
    {
        if (CurrentUserId() is Guid userId)
        {
            // Registered first, so a membership change committed while this runs still finds the connection.
            _registry.Add(userId, Context.ConnectionId);

            var memberships = await ActiveRolesAsync(userId);
            foreach (var (organizationId, role) in memberships)
            {
                await JoinGroupsAsync(organizationId, role);
            }

            // A removal or role change committed between the query and the group adds: the notifier moved this
            // connection right after its commit, and our adds may have undone that. Check again and put it right.
            if (memberships.Count > 0)
            {
                var now = await ActiveRolesAsync(userId);
                foreach (var (organizationId, role) in memberships)
                {
                    now.TryGetValue(organizationId, out var current);
                    if (current != role) await SetGroupsAsync(organizationId, current);
                }
            }
        }

        await base.OnConnectedAsync();
    }

    public override async Task OnDisconnectedAsync(Exception? exception)
    {
        if (CurrentUserId() is Guid userId)
        {
            _registry.Remove(userId, Context.ConnectionId);
        }

        await base.OnDisconnectedAsync(exception);
    }

    /// <summary>
    /// Re-checks the caller's membership in the database and (re)joins this connection to the organization's groups.
    /// The client calls it when it opens an organization page and after joining, accepting or creating one.
    /// Not an active member (or not a GUID) → <c>{ organizationId, role: null }</c>: an expected answer the client
    /// treats as "not a member", so it is not thrown (and logged) as an error.
    /// </summary>
    public async Task<HubSubscription> Subscribe(string organizationId)
    {
        if (!Guid.TryParse(organizationId, out var orgId)) return new HubSubscription(null, null);
        if (CurrentUserId() is not Guid userId) return new HubSubscription(orgId, null);

        var role = await ActiveRoleAsync(orgId, userId);
        if (role is null) return new HubSubscription(orgId, null);

        await JoinGroupsAsync(orgId, role);

        // A removal or role change committed between the check and the group adds (see OnConnectedAsync).
        var now = await ActiveRoleAsync(orgId, userId);
        if (now != role) await SetGroupsAsync(orgId, now);
        return new HubSubscription(orgId, now);
    }

    private Task<string?> ActiveRoleAsync(Guid organizationId, Guid userId) =>
        _context.OrganizationMemberships
            .AsNoTracking()
            .Where(m => m.OrganizationId == organizationId && m.UserId == userId && m.Status == MembershipStatus.Active)
            .Select(m => m.Role)
            .FirstOrDefaultAsync(Context.ConnectionAborted);

    private Task<Dictionary<Guid, string>> ActiveRolesAsync(Guid userId) =>
        _context.OrganizationMemberships
            .AsNoTracking()
            .Where(m => m.UserId == userId && m.Status == MembershipStatus.Active)
            .ToDictionaryAsync(m => m.OrganizationId, m => m.Role, Context.ConnectionAborted);

    /// <summary>The groups for <paramref name="role"/>; null (no active membership) leaves both.</summary>
    private async Task SetGroupsAsync(Guid organizationId, string? role)
    {
        if (role is not null)
        {
            await JoinGroupsAsync(organizationId, role);
            return;
        }

        await Groups.RemoveFromGroupAsync(Context.ConnectionId, GroupName(organizationId));
        await Groups.RemoveFromGroupAsync(Context.ConnectionId, AdminsGroupName(organizationId));
    }

    private async Task JoinGroupsAsync(Guid organizationId, string role)
    {
        await Groups.AddToGroupAsync(Context.ConnectionId, GroupName(organizationId));
        if (AuthorizationExtensions.IsAdminOrOwnerRole(role))
        {
            await Groups.AddToGroupAsync(Context.ConnectionId, AdminsGroupName(organizationId));
        }
        else
        {
            await Groups.RemoveFromGroupAsync(Context.ConnectionId, AdminsGroupName(organizationId));
        }
    }

    // The default IUserIdProvider maps the token's "sub" (NameIdentifier) to Context.UserIdentifier.
    private Guid? CurrentUserId() => Guid.TryParse(Context.UserIdentifier, out var id) ? id : null;
}
