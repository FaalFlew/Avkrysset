using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.SignalR;
using Microsoft.EntityFrameworkCore;
using TimePlanner.API.Data;
using TimePlanner.API.Models.Organization;
using TimePlanner.API.Utilities;

namespace TimePlanner.API.Hubs;

/// <summary>Result of <see cref="OrganizationHub.Subscribe"/>.</summary>
public sealed record HubSubscription(Guid OrganizationId, string Role);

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
    public const string NotFoundMessage = AuthorizationExtensions.OrganizationNotFoundMessage;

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

            var memberships = await _context.OrganizationMemberships
                .AsNoTracking()
                .Where(m => m.UserId == userId && m.Status == MembershipStatus.Active)
                .Select(m => new { m.OrganizationId, m.Role })
                .ToListAsync(Context.ConnectionAborted);

            foreach (var membership in memberships)
            {
                await JoinGroupsAsync(membership.OrganizationId, membership.Role);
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
    /// </summary>
    public async Task<HubSubscription> Subscribe(string organizationId)
    {
        if (CurrentUserId() is not Guid userId || !Guid.TryParse(organizationId, out var orgId))
        {
            throw new HubException(NotFoundMessage);
        }

        var role = await _context.OrganizationMemberships
            .AsNoTracking()
            .Where(m => m.OrganizationId == orgId && m.UserId == userId && m.Status == MembershipStatus.Active)
            .Select(m => m.Role)
            .FirstOrDefaultAsync(Context.ConnectionAborted)
            ?? throw new HubException(NotFoundMessage);

        await JoinGroupsAsync(orgId, role);
        return new HubSubscription(orgId, role);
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
