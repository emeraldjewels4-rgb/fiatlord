using Fusion.Bytecode;

namespace Fusion.Mobile;

public static class MauiProgram
{
    public static MauiApp CreateMauiApp() =>
        MauiApp.CreateBuilder().UseMauiApp<App>().Build();
}

public sealed class App : Application
{
    protected override Window CreateWindow(IActivationState activationState) =>
        new(new RunnerPage());
}

internal sealed class RunnerPage : ContentPage
{
    private const int MaxProgramBytes = 4 * 1024 * 1024;
    private readonly Editor input = new() { Placeholder = "Program input, one line per response", HeightRequest = 100 };
    private readonly Label result = new();
    private readonly Button open = new() { Text = "Open and run a bytecode file" };

    public RunnerPage()
    {
        Title = "Fusion Runner";
        open.Clicked += RunFile;
        Content = new ScrollView
        {
            Content = new VerticalStackLayout { Padding = 20, Spacing = 12, Children = { input, open, result } }
        };
    }

    private async void RunFile(object sender, EventArgs args)
    {
        open.IsEnabled = false;
        try
        {
            var file = await FilePicker.Default.PickAsync();
            if (file == null) return;
            if (!file.FileName.EndsWith(".fbc", StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("Choose a Fusion .fbc file.");
            using var stream = await file.OpenReadAsync();
            using var program = new MemoryStream();
            var buffer = new byte[8192];
            int count;
            while ((count = await stream.ReadAsync(buffer)) > 0)
            {
                if (program.Length + count > MaxProgramBytes)
                    throw new InvalidDataException("Program exceeds the 4 MiB limit.");
                program.Write(buffer, 0, count);
            }
            var lines = input.Text ?? "";
            result.Text = "Running…";
            result.Text = await Task.Run(() =>
            {
                using var output = new ProgramOutput();
                using var reader = new StringReader(lines);
                Runner.Run(program.ToArray(), reader, output);
                return output.ToString();
            });
        }
        catch (Exception error)
        {
            result.Text = error.Message;
        }
        finally
        {
            open.IsEnabled = true;
        }
    }

    private sealed class ProgramOutput : StringWriter
    {
        public override void Write(string value)
        {
            if (GetStringBuilder().Length + (long)value.Length > 65536)
                throw new InvalidDataException("Program output exceeds 64 KiB.");
            base.Write(value);
        }

        public override void WriteLine(string value)
        {
            Write(value);
            Write(NewLine);
        }
    }
}
