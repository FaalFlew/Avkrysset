using System.Data.Common;
using System.Net;
using System.Net.Http.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using TimePlanner.API.Data;
using TimePlanner.API.Models;
using TimePlanner.API.Models.Organization;

namespace TimePlanner.API.Tests.Integration;

/// <summary>
/// Requests that race (a double click, two tabs, two admins). The API holds them until all of them passed their
/// checks, so they really race. Exactly one may win; the others get the answer they get when sent afterwards
/// (409, or 403 for an owner who no longer is one), never a 500, a second task or membership, a second owner, or a
/// change to an issue that was just converted.
/// </summary>
[Collection(ApiCollection.Name)]
public sealed class OrganizationRaceTests
{
    private readonly ApiFixture _fixture;

    public OrganizationRaceTests(ApiFixture fixture) => _fixture = fixture;

    [Fact]
    public async Task Parallel_promotions_of_one_issue_create_one_task()
    {
        var org = await OrgTestKit.CreateAsync(_fixture);
        var title = $"Issue {Guid.NewGuid():N}";
        var issueId = await CreateIssueAsync(org.Owner, org.OrgId, title);
        var before = _fixture.Notifications.EventsFor(org.OrgId).Length;
        var url = $"/api/organizations/{org.OrgId}/issues/{issueId}/promote-to-task";
        var body = new { organizationId = org.OrgId, issueId, start = "2026-10-30T11:00:00.000Z", duration = 1.0, assigneeIds = new[] { org.Member.Id } };

        HttpResponseMessage[] responses;
        // Both requests insert their task before either marks the issue as converted.
        using (_fixture.Races.HoldSaves(2, ctx =>
                   ctx.ChangeTracker.Entries<TaskItem>().Any(e => e.State == EntityState.Added && e.Entity.Title == title)))
        {
            responses = await Task.WhenAll(org.Owner.Client.PostAsJsonAsync(url, body), org.Admin.Client.PostAsJsonAsync(url, body));
        }

        var created = Assert.Single(responses, r => r.StatusCode == HttpStatusCode.Created);
        await AssertStatusAsync(Assert.Single(responses, r => r != created),
            HttpStatusCode.Conflict, "This issue has already been converted to a task.");
        var taskId = (await OrgTestKit.ReadJsonAsync(created, HttpStatusCode.Created)).GetProperty("id").GetGuid();

        using var scope = _fixture.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<ApplicationDbContext>();
        Assert.Equal(new[] { taskId }, await db.Tasks.IgnoreQueryFilters().Where(t => t.Title == title).Select(t => t.Id).ToListAsync());
        Assert.Equal(taskId, await db.Issues.IgnoreQueryFilters().Where(i => i.Id == issueId).Select(i => i.ConvertedToTaskItemId).SingleAsync());
        Assert.Equal(1, await db.TaskAssignments.IgnoreQueryFilters().CountAsync(a => a.TaskItemId == taskId));
        Assert.Equal(new[] { "TaskCreated", "IssueUpdated" }, _fixture.Notifications.EventsFor(org.OrgId).Skip(before));
    }

    [Fact]
    public async Task Parallel_joins_by_one_user_add_one_membership()
    {
        var org = await OrgTestKit.CreateAsync(_fixture);
        var codes = await OrgTestKit.ReadJsonAsync(await org.Owner.Client.GetAsync($"/api/organizations/{org.OrgId}/join-codes"), HttpStatusCode.OK);
        var joinCode = codes.GetProperty("memberJoinCode").GetString();
        var joiner = await _fixture.CreateUserAsync();
        var before = _fixture.Notifications.EventsFor(org.OrgId).Length;

        HttpResponseMessage[] responses;
        // Every copy found no membership and inserts one.
        using (_fixture.Races.HoldSaves(3, ctx =>
                   ctx.ChangeTracker.Entries<OrganizationMembership>().Any(e => e.State == EntityState.Added && e.Entity.UserId == joiner.Id)))
        {
            responses = await Task.WhenAll(Enumerable.Range(0, 3)
                .Select(_ => joiner.Client.PostAsJsonAsync("/api/organizations/join", new { joinCode })));
        }

        var joined = Assert.Single(responses, r => r.StatusCode == HttpStatusCode.OK);
        foreach (var response in responses.Where(r => r != joined))
        {
            await AssertStatusAsync(response, HttpStatusCode.Conflict, "You are already an active member of this organization.");
        }

        using var scope = _fixture.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<ApplicationDbContext>();
        Assert.Equal(1, await db.OrganizationMemberships.IgnoreQueryFilters().CountAsync(m => m.OrganizationId == org.OrgId && m.UserId == joiner.Id));
        Assert.Equal(new[] { "MemberJoined" }, _fixture.Notifications.EventsFor(org.OrgId).Skip(before));
    }

    [Fact]
    public async Task Parallel_creates_with_one_name_make_one_organization()
    {
        var users = new[] { await _fixture.CreateUserAsync(), await _fixture.CreateUserAsync(), await _fixture.CreateUserAsync() };
        var name = $"Same name {Guid.NewGuid():N}";

        HttpResponseMessage[] responses;
        // Every copy passed the "name taken?" check and inserts the organization.
        using (_fixture.Races.HoldSaves(3, ctx =>
                   ctx.ChangeTracker.Entries<Organization>().Any(e => e.State == EntityState.Added && e.Entity.Name == name)))
        {
            responses = await Task.WhenAll(users.Select(u => u.Client.PostAsJsonAsync("/api/organizations", new { name })));
        }

        var created = Assert.Single(responses, r => r.StatusCode == HttpStatusCode.Created);
        foreach (var response in responses.Where(r => r != created))
        {
            await AssertStatusAsync(response, HttpStatusCode.Conflict, $"An organization with the name '{name}' already exists.");
        }

        var orgId = (await OrgTestKit.ReadJsonAsync(created, HttpStatusCode.Created)).GetProperty("id").GetGuid();
        using var scope = _fixture.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<ApplicationDbContext>();
        Assert.Equal(new[] { orgId }, await db.Organizations.IgnoreQueryFilters().Where(o => o.Name == name).Select(o => o.Id).ToListAsync());
        Assert.Equal(1, await db.OrganizationMemberships.IgnoreQueryFilters().CountAsync(m => m.OrganizationId == orgId));
    }

    [Fact]
    public async Task Parallel_accepts_of_one_invitation_add_one_membership()
    {
        var org = await OrgTestKit.CreateAsync(_fixture);
        var invitee = await _fixture.CreateUserAsync();
        var invitation = await OrgTestKit.ReadJsonAsync(
            await org.Admin.Client.PostAsJsonAsync($"/api/organizations/{org.OrgId}/invitations",
                new { organizationId = org.OrgId, email = invitee.Email, role = OrganizationRoles.Admin }),
            HttpStatusCode.Created);
        var invitationId = invitation.GetProperty("id").GetGuid();
        string token;
        using (var scope = _fixture.CreateScope())
        {
            token = await scope.ServiceProvider.GetRequiredService<ApplicationDbContext>().OrganizationInvitations
                .Where(i => i.Id == invitationId).Select(i => i.Token).SingleAsync();
        }

        var before = _fixture.Notifications.EventsFor(org.OrgId).Length;

        HttpResponseMessage[] responses;
        // The inbox button and the email link at once: both found the invitation pending before their transaction.
        using (_fixture.Races.HoldTransactionStarts(2))
        {
            responses = await Task.WhenAll(
                invitee.Client.PostAsync($"/api/invitations/{invitationId}/accept", null),
                invitee.Client.PostAsync($"/api/invitations/{token}/accept", null));
        }

        var accepted = Assert.Single(responses, r => r.StatusCode == HttpStatusCode.OK);
        await AssertStatusAsync(Assert.Single(responses, r => r != accepted),
            HttpStatusCode.Conflict, "This invitation has already been accepted.");

        using var check = _fixture.CreateScope();
        var db = check.ServiceProvider.GetRequiredService<ApplicationDbContext>();
        var membership = await db.OrganizationMemberships.IgnoreQueryFilters().AsNoTracking()
            .SingleAsync(m => m.OrganizationId == org.OrgId && m.UserId == invitee.Id);
        Assert.Equal((OrganizationRoles.Admin, MembershipStatus.Active), (membership.Role, membership.Status));
        Assert.Equal(InvitationStatus.Accepted,
            await db.OrganizationInvitations.IgnoreQueryFilters().Where(i => i.Id == invitationId).Select(i => i.Status).SingleAsync());
        Assert.Equal(new[] { "MemberJoined", "InvitationsChanged" }, _fixture.Notifications.EventsFor(org.OrgId).Skip(before));
    }

    [Fact]
    public async Task Parallel_ownership_transfers_leave_exactly_one_owner()
    {
        var org = await OrgTestKit.CreateAsync(_fixture);
        var codes = await OrgTestKit.ReadJsonAsync(await org.Owner.Client.GetAsync($"/api/organizations/{org.OrgId}/join-codes"), HttpStatusCode.OK);
        var secondAdmin = await _fixture.CreateUserAsync();
        await OrgTestKit.JoinAsync(secondAdmin, codes.GetProperty("adminJoinCode").GetString()!);
        var url = $"/api/organizations/{org.OrgId}/transfer-ownership";
        var before = _fixture.Notifications.EventsFor(org.OrgId).Length;

        HttpResponseMessage[] responses;
        // Two tabs, two different admins: both requests passed the "are you the owner?" check.
        using (_fixture.Races.HoldTransactionStarts(2))
        {
            responses = await Task.WhenAll(
                org.Owner.Client.PostAsJsonAsync(url, new { organizationId = org.OrgId, newOwnerUserId = org.Admin.Id }),
                org.Owner.Client.PostAsJsonAsync(url, new { organizationId = org.OrgId, newOwnerUserId = secondAdmin.Id }));
        }

        var transferred = Assert.Single(responses, r => r.StatusCode == HttpStatusCode.NoContent);
        // The loser is no longer the owner: the same 403 as a transfer sent afterwards.
        await AssertStatusAsync(Assert.Single(responses, r => r != transferred),
            HttpStatusCode.Forbidden, "Only the organization owner can transfer ownership.");

        using var scope = _fixture.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<ApplicationDbContext>();
        var owners = await db.OrganizationMemberships.IgnoreQueryFilters()
            .Where(m => m.OrganizationId == org.OrgId && m.Role == OrganizationRoles.Owner).Select(m => m.UserId).ToListAsync();
        var ownerId = await db.Organizations.IgnoreQueryFilters().Where(o => o.Id == org.OrgId).Select(o => o.OwnerId).SingleAsync();
        Assert.Equal(new[] { ownerId }, owners);
        Assert.Contains(ownerId, new[] { org.Admin.Id, secondAdmin.Id });
        Assert.Equal(OrganizationRoles.Admin, await db.OrganizationMemberships.IgnoreQueryFilters()
            .Where(m => m.OrganizationId == org.OrgId && m.UserId == org.Owner.Id).Select(m => m.Role).SingleAsync());
        Assert.Single(_fixture.Notifications.EventsFor(org.OrgId).Skip(before), e => e == "OwnershipTransferred");
    }

    [Theory]
    [InlineData("edit", "Cannot edit an issue that has already been converted to a task.")]
    [InlineData("move", "Cannot move an issue that has already been converted to a task.")]
    [InlineData("delete", "Cannot delete an issue that has already been converted to a task. Delete the task instead.")]
    public async Task A_change_racing_a_promotion_leaves_the_converted_issue_alone(string change, string message)
    {
        var org = await OrgTestKit.CreateAsync(_fixture);
        var title = $"Issue {Guid.NewGuid():N}";
        var (panelId, issueId) = await CreatePanelAndIssueAsync(org.Owner, org.OrgId, title);
        var otherPanelId = await CreatePanelAsync(org.Owner, org.OrgId, "Doing");

        Task<HttpResponseMessage> racing;
        HttpResponseMessage promoted;
        using (var paused = _fixture.Races.PauseCommand(WritesIssue(issueId)))
        {
            racing = change switch
            {
                "edit" => org.Admin.Client.PutAsJsonAsync($"/api/organizations/{org.OrgId}/issue-panels/{panelId}/issues/{issueId}",
                    new { organizationId = org.OrgId, panelId, issueId, title = "Edited", notes = "n", categoryId = org.Owner.CategoryId }),
                "move" => org.Admin.Client.PutAsJsonAsync($"/api/organizations/{org.OrgId}/issues/{issueId}/move",
                    new { organizationId = org.OrgId, issueId, newPanelId = otherPanelId }),
                _ => org.Admin.Client.DeleteAsync($"/api/organizations/{org.OrgId}/issue-panels/{panelId}/issues/{issueId}")
            };

            // The change passed its "converted?" check and is about to write when the promotion completes.
            Assert.Same(paused.Reached, await Task.WhenAny(paused.Reached, racing, Task.Delay(TimeSpan.FromSeconds(30))));
            promoted = await org.Owner.Client.PostAsJsonAsync($"/api/organizations/{org.OrgId}/issues/{issueId}/promote-to-task",
                new { organizationId = org.OrgId, issueId, start = "2026-10-30T11:00:00.000Z", duration = 1.0, assigneeIds = new[] { org.Member.Id } });
        }

        var taskId = (await OrgTestKit.ReadJsonAsync(promoted, HttpStatusCode.Created)).GetProperty("id").GetGuid();
        await AssertStatusAsync(await racing, HttpStatusCode.Conflict, message);

        using var scope = _fixture.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<ApplicationDbContext>();
        var issue = await db.Issues.IgnoreQueryFilters().AsNoTracking().SingleOrDefaultAsync(i => i.Id == issueId);
        Assert.NotNull(issue);
        Assert.Equal((title, (string?)null, panelId, (Guid?)taskId, false),
            (issue!.Title, issue.Notes, issue.IssuePanelId, issue.ConvertedToTaskItemId, issue.IsDeleted));
    }

    // --- Helpers ---

    // An UPDATE or DELETE of this issue (SaveChanges or ExecuteUpdate/ExecuteDelete); reads don't match.
    private static Func<DbCommand, bool> WritesIssue(Guid issueId) => command =>
        command.CommandText.Contains("[Issues]")
        && (command.CommandText.Contains("UPDATE ") || command.CommandText.Contains("DELETE "))
        && command.Parameters.Cast<DbParameter>().Any(p => p.Value is Guid id && id == issueId);

    private static async Task AssertStatusAsync(HttpResponseMessage response, HttpStatusCode expected, string message)
    {
        var content = await response.Content.ReadAsStringAsync();
        Assert.True(response.StatusCode == expected, $"Expected {(int)expected}, got {(int)response.StatusCode}: {content}");
        Assert.Equal(message, await OrgTestKit.ReadMessageAsync(response));
    }

    private static async Task<Guid> CreateIssueAsync(TestUser admin, Guid orgId, string title) =>
        (await CreatePanelAndIssueAsync(admin, orgId, title)).IssueId;

    private static async Task<(Guid PanelId, Guid IssueId)> CreatePanelAndIssueAsync(TestUser admin, Guid orgId, string title)
    {
        var panelId = await CreatePanelAsync(admin, orgId, "Backlog");
        var issueId = (await OrgTestKit.ReadJsonAsync(
            await admin.Client.PostAsJsonAsync($"/api/organizations/{orgId}/issue-panels/{panelId}/issues",
                new { organizationId = orgId, panelId, title, notes = (string?)null, categoryId = admin.CategoryId }),
            HttpStatusCode.Created)).GetProperty("id").GetGuid();
        return (panelId, issueId);
    }

    private static async Task<Guid> CreatePanelAsync(TestUser admin, Guid orgId, string name) =>
        (await OrgTestKit.ReadJsonAsync(
            await admin.Client.PostAsJsonAsync($"/api/organizations/{orgId}/issue-panels", new { organizationId = orgId, name }),
            HttpStatusCode.Created)).GetProperty("id").GetGuid();
}
