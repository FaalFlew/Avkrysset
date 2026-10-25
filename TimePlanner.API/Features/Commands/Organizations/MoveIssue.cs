using System.Diagnostics.CodeAnalysis;
using MediatR;
using Microsoft.EntityFrameworkCore;
using TimePlanner.API.Data;
using TimePlanner.API.Exceptions;
using TimePlanner.API.Models.Organization;
using TimePlanner.API.Services;
using TimePlanner.API.Utilities;

namespace TimePlanner.API.Features.Commands.Organizations;

public record MoveIssueCommand(Guid OrganizationId, Guid IssueId, Guid NewPanelId) : IRequest;

public class MoveIssueCommandHandler : IRequestHandler<MoveIssueCommand>
{
    private readonly ApplicationDbContext _context;
    private readonly ICurrentUserService _currentUserService;
    private readonly IOrganizationNotificationService _notificationService; // INJECT


    public MoveIssueCommandHandler(ApplicationDbContext context, ICurrentUserService currentUserService,
        IOrganizationNotificationService notificationService)
    {
        _context = context;
        _currentUserService = currentUserService;
        _notificationService = notificationService; // INJECT
    }

    public async Task Handle(MoveIssueCommand request, CancellationToken cancellationToken)
    {
        var currentUserId = _currentUserService.UserId;
        if (currentUserId == null) throw new UnauthorizedAccessException();

        // Authorization: User must be Admin or Owner to move issues.
        await _context.RequireAdminOrOwner(currentUserId.Value, request.OrganizationId, "You do not have permission to move issues in this organization.", cancellationToken);

        // 1. Find the issue to move.
        var issue = await _context.Issues
            .FirstOrDefaultAsync(i => i.Id == request.IssueId && i.OrganizationId == request.OrganizationId, cancellationToken);

        EnsureMovable(issue);

        // 2. Validate that the target panel exists within the same organization.
        var targetPanelExists = await _context.IssuePanels
            .AnyAsync(p => p.Id == request.NewPanelId && p.OrganizationId == request.OrganizationId, cancellationToken);

        if (!targetPanelExists)
        {
            throw new KeyNotFoundException("The target issue panel does not exist in this organization.");
        }

        // 3. Perform the move, only if the issue wasn't promoted (or deleted) since it was checked above: a promotion
        // racing this request must win cleanly. ExecuteUpdate skips SaveChanges, so the audit columns are set here.
        var now = DateTime.UtcNow;
        var moved = await _context.Issues
            .Where(i => i.Id == request.IssueId && i.OrganizationId == request.OrganizationId && i.ConvertedToTaskItemId == null)
            .ExecuteUpdateAsync(setters => setters
                .SetProperty(i => i.IssuePanelId, request.NewPanelId)
                .SetProperty(i => i.UpdatedByUserId, currentUserId)
                .SetProperty(i => i.UpdatedOnUtc, now), cancellationToken);
        if (moved == 0)
        {
            EnsureMovable(await _context.Issues.AsNoTracking()
                .FirstOrDefaultAsync(i => i.Id == request.IssueId && i.OrganizationId == request.OrganizationId, cancellationToken));
        }

        await _notificationService.IssueMoved(request.OrganizationId, request.IssueId, issue.IssuePanelId, request.NewPanelId);

    }

    private static void EnsureMovable([NotNull] Issue? issue)
    {
        if (issue == null)
        {
            throw new KeyNotFoundException("Issue not found in this organization.");
        }

        // A promoted issue stays where it was (it is read-only, shown only with "Show scheduled").
        if (issue.ConvertedToTaskItemId.HasValue)
        {
            throw new ConflictException("Cannot move an issue that has already been converted to a task.");
        }
    }
}