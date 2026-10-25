using Microsoft.EntityFrameworkCore;
using TimePlanner.API.Models.Organization;

namespace TimePlanner.API.Features.Commands.Organizations;

/// <summary>
/// Which invitation a request is about: the secret token from the email link, or the id shown in the signed-in
/// invitee's inbox (the inbox never sees tokens).
/// </summary>
public sealed record InvitationKey
{
    private InvitationKey(string? token, Guid? id)
    {
        Token = token;
        Id = id;
    }

    public string? Token { get; }
    public Guid? Id { get; }

    public static InvitationKey ForToken(string token) => new(token, null);
    public static InvitationKey ForId(Guid id) => new(null, id);

    public IQueryable<OrganizationInvitation> Filter(IQueryable<OrganizationInvitation> invitations)
    {
        if (Token is { } token)
        {
            return WithToken(invitations, token);
        }

        var id = Id!.Value;
        return invitations.Where(i => i.Id == id);
    }

    /// <summary>
    /// The invitation whose token is exactly <paramref name="token"/>. The column uses the database's case-insensitive
    /// collation, so a plain comparison would also accept the token with its letters' case changed (base64url is
    /// case-sensitive: that is a different token). The first comparison seeks the unique index; the binary one
    /// then checks the single row it found.
    /// </summary>
    public static IQueryable<OrganizationInvitation> WithToken(IQueryable<OrganizationInvitation> invitations, string token) =>
        invitations.Where(i => i.Token == token && EF.Functions.Collate(i.Token, BinaryCollation) == token);

    private const string BinaryCollation = "Latin1_General_100_BIN2";
}
