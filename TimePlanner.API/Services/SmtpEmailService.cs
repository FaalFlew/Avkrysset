using System.Net;
using System.Net.Mail;
using Microsoft.Extensions.Options;

namespace TimePlanner.API.Services;

/// <summary>Which email sender the app uses and who the emails come from (section "Email").</summary>
public class EmailSettings
{
    /// <summary>"Smtp" (default: any SMTP relay, e.g. Resend) or "Postmark".</summary>
    public string Provider { get; set; } = "Smtp";
    public string FromEmail { get; set; } = string.Empty;
    public string FromName { get; set; } = string.Empty;
}

/// <summary>
/// SMTP relay settings (section "Smtp"). The password is a secret (for Resend: an API key): keep it only in the
/// Azure App Settings (<c>Smtp__Password</c>), so local runs can never send email.
/// </summary>
public class SmtpSettings
{
    public string Host { get; set; } = string.Empty;
    /// <summary>587 = STARTTLS. System.Net.Mail does not support implicit TLS (port 465).</summary>
    public int Port { get; set; } = 587;
    public string Username { get; set; } = string.Empty;
    public string Password { get; set; } = string.Empty;
}

/// <summary>Sends email through an SMTP relay (Resend: smtp.resend.com:587, user "resend", password = API key).</summary>
public class SmtpEmailService : IEmailService
{
    private static readonly TimeSpan SendTimeout = TimeSpan.FromSeconds(30);

    private readonly SmtpSettings _smtp;
    private readonly EmailSettings _email;
    private readonly ILogger<SmtpEmailService> _logger;

    public SmtpEmailService(IOptions<SmtpSettings> smtp, IOptions<EmailSettings> email, ILogger<SmtpEmailService> logger)
    {
        _smtp = smtp.Value;
        _email = email.Value;
        _logger = logger;
    }

    public async Task<bool> SendEmailAsync(string toEmail, string subject, string htmlContent)
    {
        if (string.IsNullOrWhiteSpace(_smtp.Host) || string.IsNullOrEmpty(_smtp.Password) || string.IsNullOrWhiteSpace(_email.FromEmail))
        {
            _logger.LogError("SMTP is not configured (Smtp:Host, Smtp:Password and Email:FromEmail are required); no email was sent.");
            return false;
        }

        try
        {
            using var message = new MailMessage
            {
                From = new MailAddress(_email.FromEmail, _email.FromName),
                Subject = subject,
                Body = htmlContent,
                IsBodyHtml = true,
            };
            message.To.Add(new MailAddress(toEmail));

            using var client = new SmtpClient(_smtp.Host, _smtp.Port)
            {
                EnableSsl = true, // STARTTLS on port 587
                DeliveryMethod = SmtpDeliveryMethod.Network,
                UseDefaultCredentials = false, // must be set before Credentials: setting it resets them
                Credentials = new NetworkCredential(_smtp.Username, _smtp.Password),
            };
            using var timeout = new CancellationTokenSource(SendTimeout);
            await client.SendMailAsync(message, timeout.Token);

            _logger.LogInformation("Email to {ToEmail} sent via SMTP ({Host}).", toEmail, _smtp.Host);
            return true;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Failed to send email via SMTP ({Host}) to {ToEmail}.", _smtp.Host, toEmail);
            return false;
        }
    }
}

public static class EmailServiceRegistration
{
    /// <summary>Registers the email sender chosen by Email:Provider: SMTP by default, Postmark when set to "Postmark".</summary>
    public static IServiceCollection AddEmailSender(this IServiceCollection services, IConfiguration configuration)
    {
        services.Configure<EmailSettings>(configuration.GetSection("Email"));
        services.Configure<SmtpSettings>(configuration.GetSection("Smtp"));
        services.Configure<PostmarkSettings>(configuration.GetSection("PostmarkSettings"));

        if (UsesPostmark(configuration))
            services.AddScoped<IEmailService, PostmarkEmailService>();
        else
            services.AddScoped<IEmailService, SmtpEmailService>();
        return services;
    }

    public static bool UsesPostmark(IConfiguration configuration) =>
        string.Equals(configuration["Email:Provider"], "Postmark", StringComparison.OrdinalIgnoreCase);

    /// <summary>A short, non-reversible fingerprint of a secret (first 8 hex chars of its SHA-256), safe to log.</summary>
    public static string SecretFingerprint(string? secret) =>
        string.IsNullOrEmpty(secret)
            ? "(none)"
            : Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(secret)))[..8];
}
