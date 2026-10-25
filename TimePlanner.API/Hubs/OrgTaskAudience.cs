using TimePlanner.API.Models.Organization;
using TimePlanner.API.Utilities;

namespace TimePlanner.API.Hubs;

/// <summary>
/// Who gets a real-time task event. Members only see their own tasks (decision Q6), so a task event goes to the
/// organization's admins group (Owners and Admins see every task) plus, individually, the non-admin ACTIVE members
/// among the task's current and previous assignees (a previous assignee needs the update to drop the task). The
/// creator is not added: a member's GET .../tasks doesn't show tasks they only created either.
/// </summary>
public static class OrgTaskAudience
{
    public sealed record Membership(string Role, string Status);

    /// <summary>The user ids that get the event on top of the admins group, in a stable order.</summary>
    public static IReadOnlyList<Guid> Participants(
        IEnumerable<Guid> currentAssigneeIds,
        IEnumerable<Guid> previousAssigneeIds,
        IReadOnlyDictionary<Guid, Membership> membershipsByUser) =>
        currentAssigneeIds
            .Concat(previousAssigneeIds)
            .Distinct()
            .Where(id => membershipsByUser.TryGetValue(id, out var membership)
                         && membership.Status == MembershipStatus.Active
                         && !AuthorizationExtensions.IsAdminOrOwnerRole(membership.Role))
            .OrderBy(id => id.ToString("D"), StringComparer.Ordinal)
            .ToList();
}
