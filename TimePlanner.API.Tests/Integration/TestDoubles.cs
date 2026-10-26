using System.Collections.Concurrent;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using TimePlanner.API.DTOs;
using TimePlanner.API.DTOs.Organizations;
using TimePlanner.API.Services;

namespace TimePlanner.API.Tests.Integration;

/// <summary>
/// The log of every real-time event the API sent, per organization. The events are still delivered by the real
/// SignalR notifier (see <see cref="RecordingNotifier"/>), so hub clients in tests receive them.
/// </summary>
public sealed class RecordingNotificationService
{
    private readonly ConcurrentQueue<(Guid OrganizationId, string Event)> _events = new();
    private readonly ConcurrentQueue<string> _inboxEmails = new();

    public string[] EventsFor(Guid organizationId) =>
        _events.Where(e => e.OrganizationId == organizationId).Select(e => e.Event).ToArray();

    /// <summary>How many times "MyInvitationsChanged" was raised for <paramref name="email"/>.</summary>
    public int InboxChangesFor(string email) => _inboxEmails.Count(e => string.Equals(e, email, StringComparison.OrdinalIgnoreCase));

    internal void Record(Guid organizationId, string name) => _events.Enqueue((organizationId, name));

    internal void RecordInbox(string email) => _inboxEmails.Enqueue(email);
}

/// <summary>Records each event in <see cref="RecordingNotificationService"/>, then lets the real notifier send it.</summary>
public sealed class RecordingNotifier(RecordingNotificationService log, SignalROrganizationNotifier inner) : IOrganizationNotificationService
{
    private Task Record(Guid organizationId, string name, Func<Task> send)
    {
        log.Record(organizationId, name);
        return send();
    }

    public Task TaskCreated(Guid organizationId, TaskItemDto task) =>
        Record(organizationId, nameof(TaskCreated), () => inner.TaskCreated(organizationId, task));
    public Task TaskUpdated(Guid organizationId, TaskItemDto task, IReadOnlyCollection<Guid> previousAssigneeIds) =>
        Record(organizationId, nameof(TaskUpdated), () => inner.TaskUpdated(organizationId, task, previousAssigneeIds));
    public Task TaskDeleted(Guid organizationId, Guid taskId, IReadOnlyCollection<Guid> assigneeIds) =>
        Record(organizationId, nameof(TaskDeleted), () => inner.TaskDeleted(organizationId, taskId, assigneeIds));
    public Task IssueCreated(Guid organizationId, IssueDto issue) =>
        Record(organizationId, nameof(IssueCreated), () => inner.IssueCreated(organizationId, issue));
    public Task IssueUpdated(Guid organizationId, IssueDto issue) =>
        Record(organizationId, nameof(IssueUpdated), () => inner.IssueUpdated(organizationId, issue));
    public Task IssueDeleted(Guid organizationId, Guid panelId, Guid issueId) =>
        Record(organizationId, nameof(IssueDeleted), () => inner.IssueDeleted(organizationId, panelId, issueId));
    public Task IssueMoved(Guid organizationId, Guid issueId, Guid oldPanelId, Guid newPanelId) =>
        Record(organizationId, nameof(IssueMoved), () => inner.IssueMoved(organizationId, issueId, oldPanelId, newPanelId));
    public Task PanelCreated(Guid organizationId, IssuePanelDto panel) =>
        Record(organizationId, nameof(PanelCreated), () => inner.PanelCreated(organizationId, panel));
    public Task PanelUpdated(Guid organizationId, IssuePanelDto panel) =>
        Record(organizationId, nameof(PanelUpdated), () => inner.PanelUpdated(organizationId, panel));
    public Task PanelDeleted(Guid organizationId, Guid panelId) =>
        Record(organizationId, nameof(PanelDeleted), () => inner.PanelDeleted(organizationId, panelId));
    public Task OrganizationUpdated(Guid organizationId, OrganizationDto organization) =>
        Record(organizationId, nameof(OrganizationUpdated), () => inner.OrganizationUpdated(organizationId, organization));
    public Task OrganizationDeleted(Guid organizationId, IReadOnlyCollection<Guid> memberUserIds) =>
        Record(organizationId, nameof(OrganizationDeleted), () => inner.OrganizationDeleted(organizationId, memberUserIds));
    public Task MemberJoined(Guid organizationId, OrganizationMembershipDto membership) =>
        Record(organizationId, nameof(MemberJoined), () => inner.MemberJoined(organizationId, membership));
    public Task MemberLeft(Guid organizationId, Guid leftUserId) =>
        Record(organizationId, nameof(MemberLeft), () => inner.MemberLeft(organizationId, leftUserId));
    public Task MemberRemoved(Guid organizationId, Guid removedUserId, bool tasksDeleted) =>
        Record(organizationId, nameof(MemberRemoved), () => inner.MemberRemoved(organizationId, removedUserId, tasksDeleted));
    public Task MemberRoleUpdated(Guid organizationId, Guid memberUserId, string newRole) =>
        Record(organizationId, nameof(MemberRoleUpdated), () => inner.MemberRoleUpdated(organizationId, memberUserId, newRole));
    public Task MemberSettingsUpdated(Guid organizationId, OrganizationMembershipDto membership) =>
        Record(organizationId, nameof(MemberSettingsUpdated), () => inner.MemberSettingsUpdated(organizationId, membership));
    public Task OwnershipTransferred(Guid organizationId, Guid newOwnerId, Guid oldOwnerId) =>
        Record(organizationId, nameof(OwnershipTransferred), () => inner.OwnershipTransferred(organizationId, newOwnerId, oldOwnerId));
    public Task InvitationsChanged(Guid organizationId) =>
        Record(organizationId, nameof(InvitationsChanged), () => inner.InvitationsChanged(organizationId));

    public Task MyInvitationsChanged(string invitedEmail)
    {
        log.RecordInbox(invitedEmail);
        return inner.MyInvitationsChanged(invitedEmail);
    }
}

/// <summary>Stands in for the Postmark email service: nothing is sent, every message is recorded.</summary>
public sealed class RecordingEmailService : IEmailService
{
    private readonly ConcurrentQueue<SentEmail> _sent = new();

    public SentEmail[] SentTo(string email) =>
        _sent.Where(e => string.Equals(e.To, email, StringComparison.OrdinalIgnoreCase)).ToArray();

    public Task<bool> SendEmailAsync(string toEmail, string subject, string htmlContent)
    {
        _sent.Enqueue(new SentEmail(toEmail, subject, htmlContent));
        return Task.FromResult(true);
    }
}

public sealed record SentEmail(string To, string Subject, string HtmlBody);

/// <summary>
/// Counts the SQL commands the API sends while a counting window is open (tests in the collection
/// run one at a time, so only the request under test is counted).
/// </summary>
public sealed class SqlCommandCounter : DbCommandInterceptor
{
    private int _count;
    private volatile bool _counting;

    public int Count => _count;

    public IDisposable Start()
    {
        Interlocked.Exchange(ref _count, 0);
        _counting = true;
        return new Stopper(this);
    }

    private void Hit()
    {
        if (_counting)
        {
            Interlocked.Increment(ref _count);
        }
    }

    public override InterceptionResult<System.Data.Common.DbDataReader> ReaderExecuting(
        System.Data.Common.DbCommand command, CommandEventData eventData, InterceptionResult<System.Data.Common.DbDataReader> result)
    {
        Hit();
        return result;
    }

    public override ValueTask<InterceptionResult<System.Data.Common.DbDataReader>> ReaderExecutingAsync(
        System.Data.Common.DbCommand command, CommandEventData eventData, InterceptionResult<System.Data.Common.DbDataReader> result,
        CancellationToken cancellationToken = default)
    {
        Hit();
        return ValueTask.FromResult(result);
    }

    public override InterceptionResult<int> NonQueryExecuting(
        System.Data.Common.DbCommand command, CommandEventData eventData, InterceptionResult<int> result)
    {
        Hit();
        return result;
    }

    public override ValueTask<InterceptionResult<int>> NonQueryExecutingAsync(
        System.Data.Common.DbCommand command, CommandEventData eventData, InterceptionResult<int> result,
        CancellationToken cancellationToken = default)
    {
        Hit();
        return ValueTask.FromResult(result);
    }

    public override InterceptionResult<object> ScalarExecuting(
        System.Data.Common.DbCommand command, CommandEventData eventData, InterceptionResult<object> result)
    {
        Hit();
        return result;
    }

    public override ValueTask<InterceptionResult<object>> ScalarExecutingAsync(
        System.Data.Common.DbCommand command, CommandEventData eventData, InterceptionResult<object> result,
        CancellationToken cancellationToken = default)
    {
        Hit();
        return ValueTask.FromResult(result);
    }

    private sealed class Stopper(SqlCommandCounter owner) : IDisposable
    {
        public void Dispose() => owner._counting = false;
    }
}

/// <summary>
/// Makes a SaveChanges call inside the API throw, so tests can fail a transaction half-way
/// (after an earlier SaveChanges in the same transaction already wrote rows) or simulate a
/// transient error that the retrying execution strategy must recover from.
/// Arm it with a predicate that matches only the test's own data, and dispose the returned handle.
/// </summary>
public sealed class FaultInjectionInterceptor : SaveChangesInterceptor
{
    private readonly object _gate = new();
    private Func<DbContext, bool>? _when;
    private Func<Exception>? _exception;
    private int _remaining;

    public int Triggered { get; private set; }

    public IDisposable Arm(Func<DbContext, bool> when, Func<Exception> exception, int times = int.MaxValue)
    {
        lock (_gate)
        {
            _when = when;
            _exception = exception;
            _remaining = times;
            Triggered = 0;
        }

        return new Disarmer(this);
    }

    public override InterceptionResult<int> SavingChanges(DbContextEventData eventData, InterceptionResult<int> result)
    {
        ThrowIfArmed(eventData.Context);
        return result;
    }

    public override ValueTask<InterceptionResult<int>> SavingChangesAsync(
        DbContextEventData eventData, InterceptionResult<int> result, CancellationToken cancellationToken = default)
    {
        ThrowIfArmed(eventData.Context);
        return ValueTask.FromResult(result);
    }

    private void ThrowIfArmed(DbContext? context)
    {
        Exception? toThrow = null;
        lock (_gate)
        {
            if (context is not null && _when is not null && _remaining > 0 && _when(context))
            {
                _remaining--;
                Triggered++;
                toThrow = _exception!();
            }
        }

        if (toThrow is not null)
        {
            throw toThrow;
        }
    }

    private sealed class Disarmer(FaultInjectionInterceptor owner) : IDisposable
    {
        public void Dispose()
        {
            lock (owner._gate)
            {
                owner._when = null;
                owner._exception = null;
                owner._remaining = 0;
            }
        }
    }
}

/// <summary>
/// Holds parallel requests inside the API at one point (a matching SaveChanges, or the start of a transaction) until
/// all of them got there, so each one has passed its "already exists / still pending?" checks before any of them
/// writes: the race a handler must survive. Waiting gives up after a few seconds, because a correct handler may stop
/// the other requests before they reach that point. Arm it with a predicate that matches only the test's own data.
/// </summary>
public sealed class RaceGate : ISaveChangesInterceptor, IDbTransactionInterceptor, IDbCommandInterceptor
{
    private static readonly TimeSpan MaxWait = TimeSpan.FromSeconds(5);
    private static readonly TimeSpan MaxPause = TimeSpan.FromSeconds(30);

    private readonly object _gate = new();
    private Func<DbContext, bool>? _atSave;
    private bool _atTransactionStart;
    private int _expected;
    private TaskCompletionSource _allArrived = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private Func<System.Data.Common.DbCommand, bool>? _pauseWhen;
    private PausedCommand? _paused;

    /// <summary>
    /// Stops the first SQL command matching <paramref name="when"/> just before it is sent, until the returned handle
    /// is disposed: one request has passed its checks (<see cref="PausedCommand.Reached"/>), the test runs a competing
    /// request to completion, then lets the first one write.
    /// </summary>
    public PausedCommand PauseCommand(Func<System.Data.Common.DbCommand, bool> when)
    {
        var paused = new PausedCommand();
        lock (_gate)
        {
            _pauseWhen = when;
            _paused = paused;
        }

        return paused;
    }

    public async ValueTask<InterceptionResult<System.Data.Common.DbDataReader>> ReaderExecutingAsync(
        System.Data.Common.DbCommand command, CommandEventData eventData, InterceptionResult<System.Data.Common.DbDataReader> result,
        CancellationToken cancellationToken = default)
    {
        await PauseIfMatchedAsync(command);
        return result;
    }

    public async ValueTask<InterceptionResult<int>> NonQueryExecutingAsync(
        System.Data.Common.DbCommand command, CommandEventData eventData, InterceptionResult<int> result,
        CancellationToken cancellationToken = default)
    {
        await PauseIfMatchedAsync(command);
        return result;
    }

    private async Task PauseIfMatchedAsync(System.Data.Common.DbCommand command)
    {
        PausedCommand? paused;
        lock (_gate)
        {
            paused = _paused;
            if (paused is null || _pauseWhen is null || !_pauseWhen(command))
            {
                return;
            }

            _paused = null; // the first match only
            _pauseWhen = null;
        }

        paused.Arrive();
        try
        {
            await paused.Released.WaitAsync(MaxPause);
        }
        catch (TimeoutException)
        {
            // Never block the API for good.
        }
    }

    /// <summary>The next <paramref name="requests"/> SaveChanges calls matching <paramref name="when"/> wait for each other.</summary>
    public IDisposable HoldSaves(int requests, Func<DbContext, bool> when) => Arm(requests, when, atTransactionStart: false);

    /// <summary>The next <paramref name="requests"/> transactions the API begins wait for each other.</summary>
    public IDisposable HoldTransactionStarts(int requests) => Arm(requests, null, atTransactionStart: true);

    public async ValueTask<InterceptionResult<int>> SavingChangesAsync(
        DbContextEventData eventData, InterceptionResult<int> result, CancellationToken cancellationToken = default)
    {
        await ArriveAsync(eventData.Context is { } context && _atSave is { } when && when(context));
        return result;
    }

    public async ValueTask<System.Data.Common.DbTransaction> TransactionStartedAsync(
        System.Data.Common.DbConnection connection, TransactionEndEventData eventData, System.Data.Common.DbTransaction result,
        CancellationToken cancellationToken = default)
    {
        await ArriveAsync(_atTransactionStart);
        return result;
    }

    private IDisposable Arm(int requests, Func<DbContext, bool>? atSave, bool atTransactionStart)
    {
        lock (_gate)
        {
            _atSave = atSave;
            _atTransactionStart = atTransactionStart;
            _expected = requests;
            _allArrived = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        }

        return new Disarmer(this);
    }

    private async Task ArriveAsync(bool matches)
    {
        Task allArrived;
        lock (_gate)
        {
            if (!matches || _expected <= 0)
            {
                return;
            }

            allArrived = _allArrived.Task;
            if (--_expected == 0)
            {
                _allArrived.TrySetResult();
            }
        }

        try
        {
            await allArrived.WaitAsync(MaxWait);
        }
        catch (TimeoutException)
        {
            // The others were stopped earlier (or never came): carry on alone.
        }
    }

    private sealed class Disarmer(RaceGate owner) : IDisposable
    {
        public void Dispose()
        {
            lock (owner._gate)
            {
                owner._atSave = null;
                owner._atTransactionStart = false;
                owner._expected = 0;
                owner._allArrived.TrySetResult();
            }
        }
    }
}

/// <summary>A command held by <see cref="RaceGate.PauseCommand"/>; disposing it lets the command go.</summary>
public sealed class PausedCommand : IDisposable
{
    private readonly TaskCompletionSource _reached = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly TaskCompletionSource _released = new(TaskCreationOptions.RunContinuationsAsynchronously);

    /// <summary>Completes when the matching command is about to be sent.</summary>
    public Task Reached => _reached.Task;

    internal Task Released => _released.Task;

    internal void Arrive() => _reached.TrySetResult();

    public void Dispose() => _released.TrySetResult();
}

/// <summary>
/// The API's TimeProvider in the tests: the real clock plus an offset that a test can shift for a moment
/// (e.g. "30 seconds later") and that is reset when the returned handle is disposed.
/// </summary>
public sealed class TestClock : TimeProvider
{
    private long _offsetTicks;

    public TimeSpan Offset => TimeSpan.FromTicks(Interlocked.Read(ref _offsetTicks));

    public override DateTimeOffset GetUtcNow() => base.GetUtcNow() + Offset;

    public IDisposable Shift(TimeSpan offset)
    {
        Interlocked.Exchange(ref _offsetTicks, offset.Ticks);
        return new Resetter(this);
    }

    private sealed class Resetter(TestClock owner) : IDisposable
    {
        public void Dispose() => Interlocked.Exchange(ref owner._offsetTicks, 0);
    }
}
