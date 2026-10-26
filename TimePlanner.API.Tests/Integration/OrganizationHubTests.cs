using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.AspNetCore.Http.Connections;
using Microsoft.AspNetCore.SignalR;
using Microsoft.AspNetCore.SignalR.Client;

namespace TimePlanner.API.Tests.Integration;

/// <summary>
/// The real-time hub (docs/plans/organizations-phase3.md §3) with a real SignalR client over long polling against the
/// in-memory API, authenticated the way browsers do it (?access_token=). Absence checks use a later event the client
/// does get as a barrier: the server sends to one connection in order.
/// </summary>
[Collection(ApiCollection.Name)]
public sealed class OrganizationHubTests
{
    private readonly ApiFixture _fixture;

    public OrganizationHubTests(ApiFixture fixture) => _fixture = fixture;

    [Fact]
    public async Task Connecting_needs_a_token_and_query_string_tokens_only_count_for_hubs()
    {
        var user = await _fixture.CreateUserAsync();

        await using var anonymous = BuildConnection(accessToken: null);
        var refused = await Assert.ThrowsAsync<HttpRequestException>(() => anonymous.StartAsync());
        Assert.Equal(HttpStatusCode.Unauthorized, refused.StatusCode);

        // The API itself still needs the Authorization header.
        var viaQuery = await _fixture.Factory.CreateClient().GetAsync($"/api/users/me?access_token={Uri.EscapeDataString(TokenOf(user))}");
        Assert.Equal(HttpStatusCode.Unauthorized, viaQuery.StatusCode);
    }

    [Fact]
    public async Task Someone_who_joins_after_signing_in_gets_the_organizations_events_at_once()
    {
        var org = await OrgTestKit.CreateAsync(_fixture);
        var newcomer = await _fixture.CreateUserAsync(); // token issued before the membership exists
        await using var probe = await ConnectAsync(newcomer);
        var code = (await OrgTestKit.ReadJsonAsync(await org.Owner.Client.GetAsync($"/api/organizations/{org.OrgId}/join-codes"), HttpStatusCode.OK))
            .GetProperty("memberJoinCode").GetString()!;

        await OrgTestKit.JoinAsync(newcomer, code);
        await CreatePanelAsync(org.Owner, org.OrgId, "Fresh");

        var panel = await probe.WaitForAsync("PanelCreated", p => p.GetProperty("name").GetString() == "Fresh");
        Assert.Equal(org.OrgId, panel.GetProperty("organizationId").GetGuid());
        var subscription = await probe.Connection.InvokeAsync<JsonElement>("Subscribe", org.OrgId.ToString());
        Assert.Equal((org.OrgId, "Member"), (subscription.GetProperty("organizationId").GetGuid(), subscription.GetProperty("role").GetString()));
    }

    [Fact]
    public async Task Task_events_reach_admins_and_the_tasks_members_but_not_other_members()
    {
        var org = await OrgTestKit.CreateAsync(_fixture);
        var other = await _fixture.CreateUserAsync();
        await OrgTestKit.JoinAsync(other, await MemberCodeAsync(org));
        await using var admin = await ConnectAsync(org.Admin);
        await using var member = await ConnectAsync(org.Member);
        await using var otherMember = await ConnectAsync(other);

        var taskId = await OrgTestKit.CreateOrgTaskAsync(org.Owner, org.OrgId, "Private 1:1", "2026-11-03T09:00:00.000Z", 1.5, other);

        var created = await otherMember.WaitForAsync("TaskCreated", t => t.GetProperty("id").GetGuid() == taskId);
        Assert.Equal(org.OrgId, created.GetProperty("organizationId").GetGuid());
        Assert.Equal("2026-11-03T09:00:00.000Z", created.GetProperty("start").GetString()); // camelCase, UTC with Z
        Assert.Equal(JsonValueKind.Null, created.GetProperty("capabilities").ValueKind);
        await admin.WaitForAsync("TaskCreated", t => t.GetProperty("id").GetGuid() == taskId);

        await CreatePanelAsync(org.Owner, org.OrgId, "Barrier 1");
        await member.WaitForAsync("PanelCreated", p => p.GetProperty("name").GetString() == "Barrier 1");
        Assert.False(member.Received("TaskCreated"), "A member got another member's task.");

        // Reassigned to the member: both get TaskUpdated (the previous assignee to drop it), then the delete goes to the
        // current assignee only.
        Assert.Equal(HttpStatusCode.NoContent, (await org.Owner.Client.PutAsJsonAsync($"/api/organizations/{org.OrgId}/tasks/{taskId}/assignees",
            new { organizationId = org.OrgId, taskId, newAssigneeIds = new[] { org.Member.Id } })).StatusCode);
        var dropped = await otherMember.WaitForAsync("TaskUpdated", t => t.GetProperty("id").GetGuid() == taskId);
        Assert.DoesNotContain(dropped.GetProperty("assignees").EnumerateArray(), a => a.GetProperty("userId").GetGuid() == other.Id);
        await member.WaitForAsync("TaskUpdated", t => t.GetProperty("id").GetGuid() == taskId);

        Assert.Equal(HttpStatusCode.NoContent, (await org.Owner.Client.DeleteAsync($"/api/organizations/{org.OrgId}/tasks/{taskId}")).StatusCode);
        var deleted = await member.WaitForAsync("TaskDeleted");
        Assert.Equal((org.OrgId, taskId), (deleted.GetProperty("organizationId").GetGuid(), deleted.GetProperty("taskId").GetGuid()));
        await admin.WaitForAsync("TaskDeleted");
        await CreatePanelAsync(org.Owner, org.OrgId, "Barrier 2");
        await otherMember.WaitForAsync("PanelCreated", p => p.GetProperty("name").GetString() == "Barrier 2");
        Assert.False(otherMember.Received("TaskDeleted"));
    }

    [Fact]
    public async Task A_removed_member_gets_the_removal_and_then_nothing_more_from_the_organization()
    {
        var org = await OrgTestKit.CreateAsync(_fixture);
        await using var owner = await ConnectAsync(org.Owner);
        await using var member = await ConnectAsync(org.Member);
        var soleTask = await OrgTestKit.CreateOrgTaskAsync(org.Admin, org.OrgId, "Only theirs", "2026-11-04T09:00:00.000Z", 1, org.Member);

        Assert.Equal(HttpStatusCode.NoContent,
            (await org.Admin.Client.DeleteAsync($"/api/organizations/{org.OrgId}/members/{org.Member.Id}?hardDeleteTasks=true")).StatusCode);

        var removed = await member.WaitForAsync("MemberRemoved");
        Assert.Equal((org.OrgId, org.Member.Id, true), (removed.GetProperty("organizationId").GetGuid(),
            removed.GetProperty("removedUserId").GetGuid(), removed.GetProperty("tasksDeleted").GetBoolean()));
        Assert.Equal(soleTask, (await owner.WaitForAsync("TaskDeleted")).GetProperty("taskId").GetGuid());

        // Barrier on the personal channel: re-inviting them sends MyInvitationsChanged to their user id after the panel event.
        await CreatePanelAsync(org.Owner, org.OrgId, "After removal");
        Assert.Equal(HttpStatusCode.Created, (await org.Owner.Client.PostAsJsonAsync($"/api/organizations/{org.OrgId}/invitations",
            new { organizationId = org.OrgId, email = org.Member.Email, role = "Member" })).StatusCode);
        await member.WaitForAsync("MyInvitationsChanged");
        Assert.False(member.Received("PanelCreated", p => p.GetProperty("name").GetString() == "After removal"));
        Assert.Equal(org.OrgId, (await owner.WaitForAsync("InvitationsChanged")).GetProperty("organizationId").GetGuid());
        Assert.False(member.Received("InvitationsChanged")); // admins only
    }

    [Fact]
    public async Task Subscribe_rechecks_the_membership_and_role_changes_move_the_admins_group()
    {
        var org = await OrgTestKit.CreateAsync(_fixture);
        await using var outsider = await ConnectAsync(org.Outsider);
        await using var member = await ConnectAsync(org.Member);

        // Not a member: an answer without a role (not an error), and the connection joins nothing.
        var refused = await outsider.Connection.InvokeAsync<JsonElement>("Subscribe", org.OrgId.ToString());
        Assert.Equal((org.OrgId, JsonValueKind.Null), (refused.GetProperty("organizationId").GetGuid(), refused.GetProperty("role").ValueKind));
        var garbage = await outsider.Connection.InvokeAsync<JsonElement>("Subscribe", "not-a-guid");
        Assert.Equal((JsonValueKind.Null, JsonValueKind.Null), (garbage.GetProperty("organizationId").ValueKind, garbage.GetProperty("role").ValueKind));
        await CreatePanelAsync(org.Owner, org.OrgId, "Members only");
        await member.WaitForAsync("PanelCreated", p => p.GetProperty("name").GetString() == "Members only");
        Assert.False(outsider.Received("PanelCreated"));

        Assert.Equal(HttpStatusCode.NoContent, (await org.Owner.Client.PutAsJsonAsync($"/api/organizations/{org.OrgId}/members/{org.Member.Id}/role",
            new { organizationId = org.OrgId, userId = org.Member.Id, newRole = "Admin" })).StatusCode);
        var promoted = await member.WaitForAsync("MemberRoleUpdated");
        Assert.Equal((org.Member.Id, "Admin"), (promoted.GetProperty("memberUserId").GetGuid(), promoted.GetProperty("newRole").GetString()));

        // Now in the admins group: they see a task that isn't theirs.
        var adminsTask = await OrgTestKit.CreateOrgTaskAsync(org.Owner, org.OrgId, "Admin's", "2026-11-05T09:00:00.000Z", 1, org.Admin);
        await member.WaitForAsync("TaskCreated", t => t.GetProperty("id").GetGuid() == adminsTask);
        Assert.Equal("Admin", (await member.Connection.InvokeAsync<JsonElement>("Subscribe", org.OrgId.ToString())).GetProperty("role").GetString());
    }

    [Fact]
    public async Task Board_and_organization_events_carry_what_the_client_needs()
    {
        var org = await OrgTestKit.CreateAsync(_fixture);
        await using var member = await ConnectAsync(org.Member);
        var from = await CreatePanelAsync(org.Owner, org.OrgId, "Backlog");
        var to = await CreatePanelAsync(org.Owner, org.OrgId, "Doing");
        var issueId = (await OrgTestKit.ReadJsonAsync(await org.Owner.Client.PostAsJsonAsync($"/api/organizations/{org.OrgId}/issue-panels/{from}/issues",
            new { organizationId = org.OrgId, panelId = from, title = "Bug", notes = (string?)null, categoryId = org.Owner.CategoryId }),
            HttpStatusCode.Created)).GetProperty("id").GetGuid();

        Assert.Equal(HttpStatusCode.NoContent, (await org.Owner.Client.PutAsJsonAsync($"/api/organizations/{org.OrgId}/issues/{issueId}/move",
            new { organizationId = org.OrgId, issueId, newPanelId = to })).StatusCode);
        var moved = await member.WaitForAsync("IssueMoved");
        Assert.Equal((issueId, from, to), (moved.GetProperty("issueId").GetGuid(), moved.GetProperty("oldPanelId").GetGuid(), moved.GetProperty("newPanelId").GetGuid()));

        var taskId = (await OrgTestKit.ReadJsonAsync(await org.Owner.Client.PostAsJsonAsync($"/api/organizations/{org.OrgId}/issues/{issueId}/promote-to-task",
            new { organizationId = org.OrgId, issueId, start = "2026-11-05T09:00:00.000Z", duration = 1, assigneeIds = new[] { org.Owner.Id } }),
            HttpStatusCode.Created)).GetProperty("id").GetGuid();
        var promoted = await member.WaitForAsync("IssueUpdated", i => i.GetProperty("id").GetGuid() == issueId);
        Assert.Equal(taskId, promoted.GetProperty("convertedToTaskId").GetGuid());
        Assert.False(member.Received("IssueDeleted"));

        Assert.Equal(HttpStatusCode.NoContent, (await org.Owner.Client.PutAsJsonAsync($"/api/organizations/{org.OrgId}",
            new { organizationId = org.OrgId, name = org.OrgName + " renamed" })).StatusCode);
        var updated = await member.WaitForAsync("OrganizationUpdated");
        Assert.Equal(JsonValueKind.Null, updated.GetProperty("myRole").ValueKind);
        Assert.Equal(JsonValueKind.Null, updated.GetProperty("memberJoinCode").ValueKind); // never broadcast codes

        Assert.Equal(HttpStatusCode.NoContent, (await org.Owner.Client.DeleteAsync($"/api/organizations/{org.OrgId}")).StatusCode);
        Assert.Equal(org.OrgId, (await member.WaitForAsync("OrganizationDeleted")).GetProperty("organizationId").GetGuid());
    }

    // --- Helpers ---

    private static string TokenOf(TestUser user) => user.Client.DefaultRequestHeaders.Authorization!.Parameter!;

    private HubConnection BuildConnection(string? accessToken)
    {
        var server = _fixture.Factory.Server;
        var query = accessToken is null ? "" : $"?access_token={Uri.EscapeDataString(accessToken)}";
        return new HubConnectionBuilder()
            .WithUrl(new Uri(server.BaseAddress, $"hubs/organization{query}"), options =>
            {
                options.HttpMessageHandlerFactory = _ => server.CreateHandler();
                options.Transports = HttpTransportType.LongPolling;
            })
            .Build();
    }

    private async Task<HubProbe> ConnectAsync(TestUser user)
    {
        var probe = new HubProbe(BuildConnection(TokenOf(user)));
        await probe.Connection.StartAsync();

        // The server runs OnConnectedAsync (joining the groups) after the handshake; an invocation is only handled
        // after it, so its answer means the connection is in its groups.
        var answer = await probe.Connection.InvokeAsync<JsonElement>("Subscribe", Guid.Empty.ToString());
        Assert.Equal(JsonValueKind.Null, answer.GetProperty("role").ValueKind);
        return probe;
    }

    private static async Task<string> MemberCodeAsync(OrgSetup org) =>
        (await OrgTestKit.ReadJsonAsync(await org.Owner.Client.GetAsync($"/api/organizations/{org.OrgId}/join-codes"), HttpStatusCode.OK))
        .GetProperty("memberJoinCode").GetString()!;

    private static async Task<Guid> CreatePanelAsync(TestUser user, Guid orgId, string name) =>
        (await OrgTestKit.ReadJsonAsync(
            await user.Client.PostAsJsonAsync($"/api/organizations/{orgId}/issue-panels", new { organizationId = orgId, name }),
            HttpStatusCode.Created)).GetProperty("id").GetGuid();

    /// <summary>A hub connection that records every §3 event it receives.</summary>
    private sealed class HubProbe : IAsyncDisposable
    {
        private static readonly string[] Events =
        {
            "TaskCreated", "TaskUpdated", "TaskDeleted", "IssueCreated", "IssueUpdated", "IssueDeleted", "IssueMoved",
            "PanelCreated", "PanelUpdated", "PanelDeleted", "OrganizationUpdated", "OrganizationDeleted", "MemberJoined",
            "MemberLeft", "MemberRemoved", "MemberRoleUpdated", "MemberSettingsUpdated", "OwnershipTransferred",
            "InvitationsChanged", "MyInvitationsChanged"
        };

        private readonly ConcurrentQueue<(string Name, JsonElement Payload)> _received = new();
        private readonly SemaphoreSlim _arrived = new(0);

        public HubProbe(HubConnection connection)
        {
            Connection = connection;
            foreach (var name in Events)
            {
                connection.On<JsonElement>(name, payload =>
                {
                    _received.Enqueue((name, payload));
                    _arrived.Release();
                });
            }
        }

        public HubConnection Connection { get; }

        public bool Received(string name, Func<JsonElement, bool>? match = null) =>
            _received.Any(e => e.Name == name && (match?.Invoke(e.Payload) ?? true));

        public async Task<JsonElement> WaitForAsync(string name, Func<JsonElement, bool>? match = null)
        {
            var deadline = DateTime.UtcNow.AddSeconds(15);
            while (true)
            {
                foreach (var (eventName, payload) in _received)
                {
                    if (eventName == name && (match?.Invoke(payload) ?? true))
                    {
                        return payload;
                    }
                }

                var remaining = deadline - DateTime.UtcNow;
                if (remaining <= TimeSpan.Zero || !await _arrived.WaitAsync(remaining))
                {
                    throw new TimeoutException($"No {name} arrived. Received: {string.Join(", ", _received.Select(e => e.Name))}");
                }
            }
        }

        public ValueTask DisposeAsync() => Connection.DisposeAsync();
    }
}
