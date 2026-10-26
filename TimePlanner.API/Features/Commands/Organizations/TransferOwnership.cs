using FluentValidation;
using MediatR;
using Microsoft.EntityFrameworkCore;
using TimePlanner.API.Data;
using TimePlanner.API.Exceptions;
using TimePlanner.API.Models.Organization;
using TimePlanner.API.Services;
using TimePlanner.API.Utilities;

namespace TimePlanner.API.Features.Commands.Organizations;

public record TransferOwnershipCommand(Guid OrganizationId, Guid NewOwnerUserId) : IRequest;

public class TransferOwnershipCommandHandler : IRequestHandler<TransferOwnershipCommand>
{
    public const string OnlyOwnerMessage = "Only the organization owner can transfer ownership.";

    private readonly ApplicationDbContext _context;
    private readonly ICurrentUserService _currentUserService;
    private readonly ILogger<TransferOwnershipCommandHandler> _logger;
    private readonly IOrganizationNotificationService _notificationService; // INJECT


    public TransferOwnershipCommandHandler(ApplicationDbContext context, ICurrentUserService currentUserService,
        ILogger<TransferOwnershipCommandHandler> logger,
        IOrganizationNotificationService notificationService)
    {
        _context = context;
        _currentUserService = currentUserService;
        _logger = logger;
        _notificationService = notificationService; // INJECT
    }

    public async Task Handle(TransferOwnershipCommand request, CancellationToken cancellationToken)
    {
        var currentUserId = _currentUserService.UserId;
        if (currentUserId == null) throw new UnauthorizedAccessException();

        // Authorization: Only the current owner can transfer ownership.
        await _context.RequireOwner(currentUserId.Value, request.OrganizationId, OnlyOwnerMessage, cancellationToken);

        if (currentUserId == request.NewOwnerUserId)
        {
            throw new BadRequestException("You cannot transfer ownership to yourself.");
        }

        // The transaction runs inside the context's retrying execution strategy (EnableRetryOnFailure rejects a
        // user-initiated transaction outside of it). Each attempt starts with an empty change tracker and loads
        // everything it changes; disposing an uncommitted transaction rolls it back.
        var strategy = _context.Database.CreateExecutionStrategy();
        await strategy.ExecuteAsync(async () =>
        {
            _context.ChangeTracker.Clear();
            await using var transaction = await _context.Database.BeginTransactionAsync(cancellationToken);

            // 1. Hand the organization over, only if the caller still owns it. Two transfers sent at the same moment
            // (two tabs, two different admins) both passed RequireOwner above; the second UPDATE waits for the first
            // one's row lock, then matches nothing, so the organization never ends up with two Owner memberships.
            // ExecuteUpdate skips SaveChanges, so the audit columns are set here.
            var now = DateTime.UtcNow;
            var handedOver = await _context.Organizations
                .Where(o => o.Id == request.OrganizationId && o.OwnerId == currentUserId)
                .ExecuteUpdateAsync(setters => setters
                    .SetProperty(o => o.OwnerId, request.NewOwnerUserId)
                    .SetProperty(o => o.UpdatedByUserId, currentUserId)
                    .SetProperty(o => o.UpdatedOnUtc, now), cancellationToken);
            if (handedOver == 0)
            {
                // Ownership moved on (or the organization was deleted) meanwhile: the answer the request gets when it
                // arrives afterwards (403 for the former owner, now an admin; 404 when the organization is gone).
                await _context.RequireOwner(currentUserId.Value, request.OrganizationId, OnlyOwnerMessage, cancellationToken);
                throw new ForbiddenException(OnlyOwnerMessage);
            }

            // 2. Both the current and future owner's memberships.
            var currentOwnerMembership = await _context.OrganizationMemberships.SingleAsync(m => m.OrganizationId == request.OrganizationId && m.UserId == currentUserId, cancellationToken);
            var newOwnerMembership = await _context.OrganizationMemberships.FirstOrDefaultAsync(m => m.OrganizationId == request.OrganizationId && m.UserId == request.NewOwnerUserId, cancellationToken);

            // 3. Business Rule: The new owner must be an existing, active Admin (else the hand-over above rolls back).
            if (newOwnerMembership == null || newOwnerMembership.Status != MembershipStatus.Active || newOwnerMembership.Role != OrganizationRoles.Admin)
            {
                throw new BadRequestException("Ownership can only be transferred to an active Admin of the organization.");
            }

            // 4. Swap the roles.
            // a. Demote the current owner to Admin
            currentOwnerMembership.Role = OrganizationRoles.Admin;

            // b. Promote the new owner to Owner
            newOwnerMembership.Role = OrganizationRoles.Owner;

            await _context.SaveChangesAsync(cancellationToken);
            await transaction.CommitAsync(cancellationToken);
        });

        // Only after the commit, and only once even if the transaction was retried.
        await _notificationService.OwnershipTransferred(request.OrganizationId, request.NewOwnerUserId, currentUserId.Value);
        await _notificationService.MemberRoleUpdated(request.OrganizationId, request.NewOwnerUserId, OrganizationRoles.Owner);
        await _notificationService.MemberRoleUpdated(request.OrganizationId, currentUserId.Value, OrganizationRoles.Admin);

        _logger.LogInformation("Ownership of Organization {OrganizationId} transferred from User {OldOwnerId} to User {NewOwnerId}.",
            request.OrganizationId, currentUserId, request.NewOwnerUserId);
    }
}