using MediatR;
using Microsoft.EntityFrameworkCore;
using TimePlanner.API.Data;
using TimePlanner.API.Exceptions;
using TimePlanner.API.Features.Queries.Organizations;
using TimePlanner.API.Models.Organization;
using TimePlanner.API.Services;

namespace TimePlanner.API.Features.Commands.Organizations;

/// <summary>
/// Declines an invitation. By id (inbox): the signed-in user's email must be the invited one. By token (email link):
/// whoever holds the token. 404 unknown, 400 expired, 409 already answered.
/// </summary>
public record DeclineInvitationCommand(InvitationKey Key) : IRequest;

public class DeclineInvitationCommandHandler : IRequestHandler<DeclineInvitationCommand>
{
    private readonly ApplicationDbContext _context;
    private readonly ICurrentUserService _currentUserService;
    private readonly IOrganizationNotificationService _notificationService;

    public DeclineInvitationCommandHandler(ApplicationDbContext context, ICurrentUserService currentUserService,
        IOrganizationNotificationService notificationService)
    {
        _context = context;
        _currentUserService = currentUserService;
        _notificationService = notificationService;
    }

    public async Task Handle(DeclineInvitationCommand request, CancellationToken cancellationToken)
    {
        var invitations = request.Key.Filter(_context.OrganizationInvitations);
        var notFound = InvitationProjections.NotFoundMessage;

        if (request.Key.Id is not null)
        {
            var userId = _currentUserService.UserId ?? throw new UnauthorizedAccessException();
            var email = await _context.Users.Where(u => u.Id == userId).Select(u => u.Email).SingleOrDefaultAsync(cancellationToken)
                        ?? throw new UnauthorizedAccessException();
            invitations = invitations.Where(i => i.InvitedUserEmail == email);
            notFound = AcceptInvitationCommandHandler.NotYoursMessage;
        }

        var invitation = await invitations.FirstOrDefaultAsync(cancellationToken) ?? throw new KeyNotFoundException(notFound);

        await EnsurePendingAsync(_context, invitation, cancellationToken);

        await AnswerAsync(_context, invitation.Id, InvitationStatus.Declined, _currentUserService.UserId, cancellationToken);

        await _notificationService.InvitationsChanged(invitation.OrganizationId);
        await _notificationService.MyInvitationsChanged(invitation.InvitedUserEmail);
    }

    /// <summary>
    /// Moves a pending invitation to <paramref name="newStatus"/> with one conditional UPDATE. Answers sent at the same
    /// moment (a double click, accept in one tab and decline in another, a rescind while the invitee accepts) all pass
    /// <see cref="EnsurePendingAsync"/>; only the first UPDATE still finds the row pending, the others get the usual 409.
    /// ExecuteUpdate skips SaveChanges, so the audit columns are set here.
    /// </summary>
    public static async Task AnswerAsync(
        ApplicationDbContext context, Guid invitationId, string newStatus, Guid? userId, CancellationToken cancellationToken)
    {
        var now = DateTime.UtcNow;
        var changed = await context.OrganizationInvitations
            .Where(i => i.Id == invitationId && i.Status == InvitationStatus.Pending)
            .ExecuteUpdateAsync(setters => setters
                .SetProperty(i => i.Status, newStatus)
                .SetProperty(i => i.UpdatedByUserId, userId)
                .SetProperty(i => i.UpdatedOnUtc, now), cancellationToken);
        if (changed == 1)
        {
            return;
        }

        var status = await context.OrganizationInvitations.AsNoTracking()
            .Where(i => i.Id == invitationId)
            .Select(i => i.Status)
            .FirstOrDefaultAsync(cancellationToken);
        throw status is null
            ? new KeyNotFoundException(InvitationProjections.NotFoundMessage)
            : InvitationProjections.AlreadyAnswered(status);
    }

    /// <summary>
    /// Throws unless the (tracked) invitation can still be answered: 400 when it expired (a pending one is marked
    /// Expired on the way), 409 when it was accepted, declined or rescinded.
    /// </summary>
    public static async Task EnsurePendingAsync(ApplicationDbContext context, OrganizationInvitation invitation, CancellationToken cancellationToken)
    {
        var status = InvitationProjections.EffectiveStatus(invitation.Status, invitation.ExpiryUtc, DateTime.UtcNow);
        if (status == InvitationStatus.Pending)
        {
            return;
        }

        if (status == InvitationStatus.Expired)
        {
            if (invitation.Status == InvitationStatus.Pending)
            {
                invitation.Status = InvitationStatus.Expired;
                await context.SaveChangesAsync(cancellationToken);
            }

            throw new BadRequestException(InvitationProjections.ExpiredMessage);
        }

        throw InvitationProjections.AlreadyAnswered(status);
    }
}
