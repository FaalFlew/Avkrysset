using Microsoft.Extensions.Options;
using PostmarkDotNet;

namespace TimePlanner.API.Services;

/// <summary>Postmark settings (section "PostmarkSettings"). Only used when Email:Provider is "Postmark".</summary>
public class PostmarkSettings
{
    public string ServerToken { get; set; } = string.Empty;
    /// <summary>Legacy sender settings; Email:FromEmail / Email:FromName take precedence.</summary>
    public string FromEmail { get; set; } = string.Empty;
    public string FromName { get; set; } = string.Empty;
}

/// <summary>Sends email through the Postmark API (Email:Provider = "Postmark").</summary>
public class PostmarkEmailService : IEmailService
{
    private readonly ILogger<PostmarkEmailService> _logger;
    private readonly PostmarkSettings _settings;
    private readonly string _fromEmail;
    private readonly string _fromName;

    public PostmarkEmailService(IOptions<PostmarkSettings> settings, IOptions<EmailSettings> email, ILogger<PostmarkEmailService> logger)
    {
        _settings = settings.Value;
        _fromEmail = string.IsNullOrWhiteSpace(email.Value.FromEmail) ? _settings.FromEmail : email.Value.FromEmail;
        _fromName = string.IsNullOrWhiteSpace(email.Value.FromName) ? _settings.FromName : email.Value.FromName;
        _logger = logger;
    }

    public async Task<bool> SendEmailAsync(string toEmail, string subject, string htmlContent)
    {
        if (string.IsNullOrEmpty(_settings.ServerToken))
        {
            _logger.LogError("Postmark Server Token is not configured.");
            return false;
        }

        try
        {
            // The Postmark client is lightweight and can be created per request.
            var client = new PostmarkClient(_settings.ServerToken);

            var message = new PostmarkMessage
            {
                To = toEmail,
                From = $"{_fromName} <{_fromEmail}>",
                TrackOpens = true,
                Subject = subject,
                HtmlBody = htmlContent,
                MessageStream = "outbound" // Use "outbound" for transactional emails
            };

            var response = await client.SendMessageAsync(message);

            if (response.Status == PostmarkStatus.Success)
            {
                // Postmark answers "OK" for a real send. Its test token answers "Test job accepted" and never
                // delivers, so anything other than "OK" is worth a warning.
                if (string.Equals(response.Message, "OK", StringComparison.OrdinalIgnoreCase))
                {
                    _logger.LogInformation("Email to {ToEmail} sent successfully via Postmark. MessageID: {MessageID}",
                        toEmail, response.MessageID);
                }
                else
                {
                    _logger.LogWarning("Postmark accepted the email to {ToEmail} with \"{Message}\" (not \"OK\"): it may not be delivered. MessageID: {MessageID}",
                        toEmail, response.Message, response.MessageID);
                }
                return true;
            }
            else
            {
                _logger.LogError("Failed to send email via Postmark to {ToEmail}. Status: {Status}, Message: {Message}",
                    toEmail, response.Status, response.Message);
                return false;
            }
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "An unexpected error occurred while sending an email with Postmark to {ToEmail}.", toEmail);
            return false;
        }
    }
}
