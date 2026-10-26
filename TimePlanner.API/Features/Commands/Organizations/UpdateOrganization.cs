using FluentValidation;
using MediatR;
using Microsoft.EntityFrameworkCore;
using TimePlanner.API.Data;
using TimePlanner.API.Features.Queries.Organizations;
using TimePlanner.API.Exceptions;
using TimePlanner.API.Services;
using TimePlanner.API.Utilities;

namespace TimePlanner.API.Features.Commands.Organizations;

// TimeZoneId: new IANA zone for the organization's calendar, or null to keep the current one.
public record UpdateOrganizationCommand(Guid OrganizationId, string Name, string? TimeZoneId = null) : IRequest;

public class UpdateOrganizationCommandValidator : AbstractValidator<UpdateOrganizationCommand>
{
    public UpdateOrganizationCommandValidator()
    {
        RuleFor(x => x.OrganizationId).NotEmpty();
        RuleFor(x => x.Name).NotEmpty().MaximumLength(150);
        RuleFor(x => x.TimeZoneId)
            .Must(ClientTimeZone.IsKnown).WithMessage(OrganizationTimeZoneRules.UnknownTimeZone)
            .When(x => x.TimeZoneId is not null);
    }
}

public class UpdateOrganizationCommandHandler : IRequestHandler<UpdateOrganizationCommand>
{
    private readonly ApplicationDbContext _context;
    private readonly ICurrentUserService _currentUserService;
    private readonly IOrganizationNotificationService _notificationService; // INJECT

    public UpdateOrganizationCommandHandler(ApplicationDbContext context, ICurrentUserService currentUserService,
        IOrganizationNotificationService notificationService)
    {
        _context = context;
        _currentUserService = currentUserService;
        _notificationService = notificationService; // INJECT

    }

    public async Task Handle(UpdateOrganizationCommand request, CancellationToken cancellationToken)
    {
        var currentUserId = _currentUserService.UserId;
        if (currentUserId == null) throw new UnauthorizedAccessException();

        // Authorization: User must be an Admin or Owner.
        await _context.RequireAdminOrOwner(currentUserId.Value, request.OrganizationId, "You do not have permission to edit this organization's settings.", cancellationToken);

        var organization = await _context.Organizations
            .FirstOrDefaultAsync(o => o.Id == request.OrganizationId, cancellationToken);

        if (organization == null)
        {
            throw new KeyNotFoundException("Organization not found.");
        }

        // Business Rule: Check if the new name is already taken by another organization.
        var nameExists = await _context.Organizations
            .AnyAsync(o => o.Name == request.Name && o.Id != request.OrganizationId, cancellationToken);
        if (nameExists)
        {
            throw CreateOrganizationCommandHandler.DuplicateName(request.Name);
        }

        organization.Name = request.Name;
        if (request.TimeZoneId is not null)
        {
            organization.TimeZoneId = request.TimeZoneId;
        }
        // The UpdatedOnUtc/UpdatedByUserId will be set by the DbContext's SaveChangesAsync override.

        try
        {
            await _context.SaveChangesAsync(cancellationToken);
        }
        catch (DbUpdateException ex) when (DbErrors.IsUniqueViolation(ex))
        {
            // Only the name index can reject this update: another organization took the name at the same moment.
            throw CreateOrganizationCommandHandler.DuplicateName(request.Name);
        }
        // Sent to every member: no role, no join codes.
        await _notificationService.OrganizationUpdated(request.OrganizationId, OrganizationDtoMapper.For(organization, null));
    }
}