using MediatR;
using Microsoft.EntityFrameworkCore;
using TimePlanner.API.Data;
using TimePlanner.API.Services;
using TimePlanner.API.Utilities;

namespace TimePlanner.API.Features.Commands.Organizations;

public record DeleteOrganizationCommand(Guid OrganizationId) : IRequest;

public class DeleteOrganizationCommandHandler : IRequestHandler<DeleteOrganizationCommand>
{
    private readonly ApplicationDbContext _context;
    private readonly ICurrentUserService _currentUserService;
    private readonly ILogger<DeleteOrganizationCommandHandler> _logger;
    private readonly IOrganizationNotificationService _notificationService;

    public DeleteOrganizationCommandHandler(ApplicationDbContext context, ICurrentUserService currentUserService,
        ILogger<DeleteOrganizationCommandHandler> logger, IOrganizationNotificationService notificationService)
    {
        _context = context;
        _currentUserService = currentUserService;
        _logger = logger;
        _notificationService = notificationService;
    }

    public async Task Handle(DeleteOrganizationCommand request, CancellationToken cancellationToken)
    {
        var currentUserId = _currentUserService.UserId;
        if (currentUserId == null) throw new UnauthorizedAccessException();

        // Authorization: Only the owner can delete the organization.
        await _context.RequireOwner(currentUserId.Value, request.OrganizationId, "Only the organization owner can delete the organization.", cancellationToken);

        var organization = await _context.Organizations.FindAsync(new object[] { request.OrganizationId }, cancellationToken);
        if (organization == null)
        {
            // Organization already deleted, so the desired state is achieved.
            return;
        }

        // Read before the memberships cascade away: their connections leave the hub groups after the event.
        var memberUserIds = await _context.OrganizationMemberships
            .Where(m => m.OrganizationId == request.OrganizationId)
            .Select(m => m.UserId)
            .ToListAsync(cancellationToken);

        _context.Organizations.Remove(organization);
        await _context.SaveChangesAsync(cancellationToken);

        await _notificationService.OrganizationDeleted(request.OrganizationId, memberUserIds);

        _logger.LogWarning("Organization {OrganizationId} and all its associated data has been permanently deleted by Owner {UserId}.",
            request.OrganizationId, currentUserId);
    }
}
