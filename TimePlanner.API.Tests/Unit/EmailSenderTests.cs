using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using TimePlanner.API.Services;

namespace TimePlanner.API.Tests.Unit;

/// <summary>
/// Which email sender the app uses. A wrong pick fails silently in production (the API answers 200 and no email
/// arrives), which is exactly how the Postmark outage went unnoticed.
/// </summary>
public sealed class EmailSenderTests
{
    private static IEmailService Resolve(params (string Key, string? Value)[] settings)
    {
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(settings.Select(s => new KeyValuePair<string, string?>(s.Key, s.Value)))
            .Build();
        var services = new ServiceCollection().AddLogging();
        services.AddEmailSender(configuration);
        return services.BuildServiceProvider().CreateScope().ServiceProvider.GetRequiredService<IEmailService>();
    }

    [Fact]
    public void Smtp_is_the_default_sender()
    {
        Assert.IsType<SmtpEmailService>(Resolve());
        Assert.IsType<SmtpEmailService>(Resolve(("Email:Provider", "Smtp")));
    }

    [Fact]
    public void Postmark_is_used_only_when_chosen()
    {
        Assert.IsType<PostmarkEmailService>(Resolve(("Email:Provider", "postmark")));
    }

    [Fact]
    public async Task Smtp_without_a_password_reports_failure_instead_of_throwing()
    {
        var sender = new SmtpEmailService(
            Options.Create(new SmtpSettings { Host = "smtp.resend.com", Username = "resend", Password = "" }),
            Options.Create(new EmailSettings { FromEmail = "confirm@avkrysset.no", FromName = "Confirm Avkrysset" }),
            NullLogger<SmtpEmailService>.Instance);

        Assert.False(await sender.SendEmailAsync("someone@example.com", "Subject", "<p>Body</p>"));
    }
}
