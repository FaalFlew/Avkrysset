using TimePlanner.API.Hubs;
using TimePlanner.API.Models.Organization;

namespace TimePlanner.API.Tests.Unit;

/// <summary>
/// Who gets a task event besides the admins group (decision Q6: members only see their own tasks). A mistake here
/// leaks other people's task titles to members, or leaves a member's planner stale.
/// </summary>
public sealed class OrgTaskAudienceTests
{
    private static readonly Guid Member = Guid.Parse("10000000-0000-0000-0000-000000000001");
    private static readonly Guid OtherMember = Guid.Parse("10000000-0000-0000-0000-000000000002");
    private static readonly Guid Admin = Guid.Parse("10000000-0000-0000-0000-000000000003");
    private static readonly Guid Owner = Guid.Parse("10000000-0000-0000-0000-000000000004");
    private static readonly Guid FormerMember = Guid.Parse("10000000-0000-0000-0000-000000000005");
    private static readonly Guid RemovedMember = Guid.Parse("10000000-0000-0000-0000-000000000006");
    private static readonly Guid NoMembership = Guid.Parse("10000000-0000-0000-0000-000000000007");

    private static readonly Dictionary<Guid, OrgTaskAudience.Membership> Memberships = new()
    {
        [Member] = new(OrganizationRoles.Member, MembershipStatus.Active),
        [OtherMember] = new(OrganizationRoles.Member, MembershipStatus.Active),
        [Admin] = new(OrganizationRoles.Admin, MembershipStatus.Active),
        [Owner] = new(OrganizationRoles.Owner, MembershipStatus.Active),
        [FormerMember] = new(OrganizationRoles.Member, MembershipStatus.Left),
        [RemovedMember] = new(OrganizationRoles.Member, MembershipStatus.Removed),
    };

    [Fact]
    public void Only_active_members_who_are_not_admins_are_added_individually()
    {
        var participants = OrgTaskAudience.Participants(
            new[] { Member, Admin, Owner, FormerMember, RemovedMember, NoMembership, Member }, Array.Empty<Guid>(), Memberships);

        // Admins already get every task event through the admins group; people who left get nothing.
        Assert.Equal(new[] { Member }, participants);
    }

    [Fact]
    public void Previous_assignees_are_included_so_they_can_drop_the_task()
    {
        var participants = OrgTaskAudience.Participants(new[] { OtherMember }, new[] { Member, OtherMember }, Memberships);

        Assert.Equal(new[] { Member, OtherMember }, participants);
    }

    [Fact]
    public void A_task_assigned_only_to_admins_goes_to_the_admins_group_alone()
    {
        Assert.Empty(OrgTaskAudience.Participants(new[] { Admin, Owner }, new[] { FormerMember }, Memberships));
    }
}
