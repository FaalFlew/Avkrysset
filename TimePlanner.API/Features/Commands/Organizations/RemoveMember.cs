using FluentValidation;
using MediatR;
using Microsoft.EntityFrameworkCore;
using TimePlanner.API.Data;
using TimePlanner.API.Exceptions;
using TimePlanner.API.Features.Queries.Tasks;
using TimePlanner.API.Models.Organization;
using TimePlanner.API.Services;
using TimePlanner.API.Utilities;

namespace TimePlanner.API.Features.Commands.Organizations;

public record RemoveMemberCommand(Guid OrganizationId, Guid UserId, bool HardDeleteTasks) : IRequest;

public class RemoveMemberCommandHandler : IRequestHandler<RemoveMemberCommand>
{
    private readonly ApplicationDbContext _context;
    private readonly ICurrentUserService _currentUserService;
    private readonly IOrganizationNotificationService _notificationService; // INJECT

    public RemoveMemberCommandHandler(ApplicationDbContext context, ICurrentUserService currentUserService,
        IOrganizationNotificationService notificationService)
    {
        _context = context;
        _currentUserService = currentUserService;
        _notificationService = notificationService; // INJECT

    }

    public async Task Handle(RemoveMemberCommand request, CancellationToken cancellationToken)
    {
        var currentUserId = _currentUserService.UserId;
        if (currentUserId == null) throw new UnauthorizedAccessException();

        // Authorization Check: Current user must be Admin or Owner.
        var actor = await _context.RequireAdminOrOwner(currentUserId.Value, request.OrganizationId, "You do not have permission to remove members from this organization.", cancellationToken);

        var membershipToRemove = await _context.OrganizationMemberships
            .FirstOrDefaultAsync(m => m.OrganizationId == request.OrganizationId && m.UserId == request.UserId, cancellationToken);

        if (membershipToRemove == null)
        {
            // The user isn't a member, so the desired state is achieved. Do nothing.
            return;
        }

        // Business Rule: The Owner cannot be removed.
        if (membershipToRemove.Role == OrganizationRoles.Owner)
        {
            throw new ConflictException("The organization owner cannot be removed. Transfer ownership first.");
        }

        // Business Rule (decision Q-E): only the Owner may remove an Admin, consistent with demoting one.
        if (membershipToRemove.Role == OrganizationRoles.Admin && actor.Role != OrganizationRoles.Owner)
        {
            throw new ForbiddenException("Only the organization owner can remove an admin.");
        }

        // --- Soft Leave vs. Hard Delete Logic ---

        // This is the "soft leave" part. The membership is marked as removed.
        membershipToRemove.Status = MembershipStatus.Removed;

        // For the real-time events after the save: deleted tasks (with their assignees) and shared tasks that only lose
        // this member.
        var deletedTasks = new List<(Guid TaskId, List<Guid> AssigneeIds)>();
        var sharedTasks = new List<(Guid TaskId, List<Guid> PreviousAssigneeIds)>();

        if (request.HardDeleteTasks)
        {
            // 1. Find all task assignments for the user being removed within this organization.
            var userAssignments = await _context.TaskAssignments
                .Where(a => a.AssigneeId == request.UserId && a.TaskItem.OrganizationId == request.OrganizationId)
                .Include(a => a.TaskItem)
                .ThenInclude(t => t.Assignments)
                .ToListAsync(cancellationToken);

            var assignmentsToRemove = new List<TaskAssignment>();
            var tasksToDelete = new List<TimePlanner.API.Models.TaskItem>();

            foreach (var assignment in userAssignments)
            {
                var assigneeIds = assignment.TaskItem.Assignments.Select(a => a.AssigneeId).ToList();

                // If the user being removed is the ONLY assignee on this task...
                if (assignment.TaskItem.Assignments.Count == 1)
                {
                    // ...then we delete the entire task.
                    tasksToDelete.Add(assignment.TaskItem);
                    deletedTasks.Add((assignment.TaskItemId, assigneeIds));
                }
                else
                {
                    // ...otherwise, we only remove this user's assignment from the task.
                    assignmentsToRemove.Add(assignment);
                    sharedTasks.Add((assignment.TaskItemId, assigneeIds));
                }
            }

            if (tasksToDelete.Any())
            {
                _context.Tasks.RemoveRange(tasksToDelete);
            }
            if (assignmentsToRemove.Any())
            {
                _context.TaskAssignments.RemoveRange(assignmentsToRemove);
            }
        }

        await _context.SaveChangesAsync(cancellationToken);

        foreach (var (taskId, assigneeIds) in deletedTasks)
        {
            await _notificationService.TaskDeleted(request.OrganizationId, taskId, assigneeIds);
        }

        if (sharedTasks.Count > 0)
        {
            var sharedIds = sharedTasks.Select(t => t.TaskId).ToList();
            var updated = (await _context.Tasks.AsNoTracking()
                    .Where(t => sharedIds.Contains(t.Id))
                    .Select(TaskProjections.ToDto)
                    .ToListAsync(cancellationToken))
                .ToDictionary(t => t.Id);
            foreach (var (taskId, previousAssigneeIds) in sharedTasks)
            {
                await _notificationService.TaskUpdated(request.OrganizationId, updated[taskId], previousAssigneeIds);
            }
        }

        // Last: it also takes the member's connections out of the organization's groups.
        await _notificationService.MemberRemoved(request.OrganizationId, request.UserId, tasksDeleted: request.HardDeleteTasks);
    }
}