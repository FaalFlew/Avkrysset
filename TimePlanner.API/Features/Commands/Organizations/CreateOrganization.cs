using FluentValidation;
using MediatR;
using Microsoft.EntityFrameworkCore;
using System.Security.Cryptography;
using TimePlanner.API.Data;
using TimePlanner.API.Services;
using TimePlanner.API.Exceptions;
using TimePlanner.API.DTOs.Organizations;
using TimePlanner.API.Features.Queries.Organizations;
using TimePlanner.API.Models.Organization;
using TimePlanner.API.Utilities;

namespace TimePlanner.API.Features.Commands.Organizations;

// TimeZoneId: IANA zone for the organization's calendar. The controller fills it from the creator's
// X-Time-Zone header when the body doesn't set it (unknown or missing header => "UTC").
public record CreateOrganizationCommand(string Name, string? TimeZoneId = null) : IRequest<OrganizationDto>;

public class CreateOrganizationCommandValidator : AbstractValidator<CreateOrganizationCommand>
{
    public CreateOrganizationCommandValidator()
    {
        RuleFor(x => x.Name).NotEmpty().MaximumLength(150);
        RuleFor(x => x.TimeZoneId)
            .Must(ClientTimeZone.IsKnown).WithMessage(OrganizationTimeZoneRules.UnknownTimeZone)
            .When(x => x.TimeZoneId is not null);
    }
}

public static class OrganizationTimeZoneRules
{
    public const string UnknownTimeZone = "Unknown time zone. Use an IANA time zone such as Europe/Oslo.";
}

public class CreateOrganizationCommandHandler : IRequestHandler<CreateOrganizationCommand, OrganizationDto>
{
    private readonly ApplicationDbContext _context;
    private readonly ICurrentUserService _currentUserService;

    public CreateOrganizationCommandHandler(ApplicationDbContext context, ICurrentUserService currentUserService)
    {
        _context = context;
        _currentUserService = currentUserService;
    }

    public async Task<OrganizationDto> Handle(CreateOrganizationCommand request, CancellationToken cancellationToken)
    {
        var userId = _currentUserService.UserId;
        if (userId == null)
        {
            throw new UnauthorizedAccessException();
        }

        // Rule: An organization name must be unique.
        var nameExists = await _context.Organizations.AnyAsync(o => o.Name == request.Name, cancellationToken);
        if (nameExists)
        {
            throw DuplicateName(request.Name);
        }

        try
        {
            return OrganizationDtoMapper.For(await CreateWithOwnerAsync(request, userId.Value, cancellationToken), OrganizationRoles.Owner);
        }
        catch (DbUpdateException ex) when (DbErrors.IsUniqueViolation(ex))
        {
            // Created by someone else at the same moment (the unique name index). Any other unique violation
            // (a join code collision) stays an error.
            if (!await _context.Organizations.AnyAsync(o => o.Name == request.Name, cancellationToken))
            {
                throw;
            }

            throw DuplicateName(request.Name);
        }
    }

    public static ConflictException DuplicateName(string name) =>
        new($"An organization with the name '{name}' already exists.");

    private async Task<Organization> CreateWithOwnerAsync(CreateOrganizationCommand request, Guid userId, CancellationToken cancellationToken)
    {
        // The transaction ensures that creating the organization and adding the creator as the Owner
        // is an "all or nothing" atomic operation. It runs inside the context's retrying execution strategy
        // (EnableRetryOnFailure rejects a user-initiated transaction outside of it); a retry starts over
        // with an empty change tracker, and disposing an uncommitted transaction rolls it back.
        var strategy = _context.Database.CreateExecutionStrategy();
        return await strategy.ExecuteAsync(async () =>
        {
            _context.ChangeTracker.Clear();
            await using var transaction = await _context.Database.BeginTransactionAsync(cancellationToken);

            var organization = new Organization
            {
                Name = request.Name,
                OwnerId = userId,
                TimeZoneId = request.TimeZoneId ?? "UTC",
                // Set codes to expire in 7 days by default.
                MemberJoinCode = GenerateJoinCode(),
                MemberJoinCodeExpiryUtc = DateTime.UtcNow.AddDays(7),
                AdminJoinCode = GenerateJoinCode(),
                AdminJoinCodeExpiryUtc = DateTime.UtcNow.AddDays(7)
            };
            _context.Organizations.Add(organization);
            await _context.SaveChangesAsync(cancellationToken);

            // The creator automatically becomes the first member with the 'Owner' role.
            var membership = new OrganizationMembership
            {
                OrganizationId = organization.Id,
                UserId = userId,
                Role = OrganizationRoles.Owner,
                Status = MembershipStatus.Active
            };
            _context.OrganizationMemberships.Add(membership);
            await _context.SaveChangesAsync(cancellationToken);

            await transaction.CommitAsync(cancellationToken);
            return organization;
        });
    }

    private static string GenerateJoinCode()
    {
        // Generates a random, 8-character alphanumeric code.
        const string chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // No I, O, 0, 1 for readability
        return new string(Enumerable.Repeat(chars, 8)
            .Select(s => s[RandomNumberGenerator.GetInt32(s.Length)]).ToArray());
    }
}