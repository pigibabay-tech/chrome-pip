// Точка входа помощника Auto PiP.
// Без аргументов открывает окно настройки; с --cli выполняет одну команду
// (status/apply/rollback) и пишет результат в JSON — это для автотестов.
using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Windows.Forms;

namespace AutoPiPHelper
{
    internal static class Program
    {
        [STAThread]
        private static int Main(string[] args)
        {
            Dictionary<string, string> options = ParseArguments(args);
            if (options.ContainsKey("cli") || options.ContainsKey("command"))
                return RunCli(options);

            string localAppDataOption = GetOption(options, "local-appdata");
            string localAppData = localAppDataOption;
            if (string.IsNullOrEmpty(localAppData))
                localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            bool skipChromeCheck = HasFlag(options, "skip-chrome-check");
            bool forceChromeRunning = HasFlag(options, "force-chrome-running");
            string chromeRunningFile = GetOption(options, "chrome-running-file");
            int backgroundTestPid = GetIntOption(options, "background-test-pid");
            bool allowBackgroundClose = backgroundTestPid > 0
                || (string.IsNullOrEmpty(localAppDataOption)
                    && !skipChromeCheck
                    && !forceChromeRunning
                    && string.IsNullOrEmpty(chromeRunningFile));

            try
            {
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                HelperService service = new HelperService(
                    localAppData,
                    skipChromeCheck,
                    forceChromeRunning,
                    chromeRunningFile,
                    allowBackgroundClose,
                    backgroundTestPid);
                Application.Run(new MainForm(service));
                return 0;
            }
            catch (Exception ex)
            {
                try
                {
                    MessageBox.Show(
                        "Не удалось запустить помощник: " + ex.Message,
                        "Auto PiP",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Error);
                }
                catch { }
                return 1;
            }
        }

        private static int RunCli(Dictionary<string, string> options)
        {
            string localAppDataOption = GetOption(options, "local-appdata");
            string localAppData = localAppDataOption;
            if (string.IsNullOrEmpty(localAppData))
                localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string resultPath = GetOption(options, "result");
            string command = (GetOption(options, "command") ?? "status").ToLowerInvariant();
            bool skipChromeCheck = HasFlag(options, "skip-chrome-check");
            bool forceChromeRunning = HasFlag(options, "force-chrome-running");
            string chromeRunningFile = GetOption(options, "chrome-running-file");
            int backgroundTestPid = GetIntOption(options, "background-test-pid");
            bool allowBackgroundClose = backgroundTestPid > 0
                || (string.IsNullOrEmpty(localAppDataOption)
                    && !skipChromeCheck
                    && !forceChromeRunning
                    && string.IsNullOrEmpty(chromeRunningFile));

            SetupResult result;
            try
            {
                HelperService service = new HelperService(
                    localAppData,
                    skipChromeCheck,
                    forceChromeRunning,
                    chromeRunningFile,
                    allowBackgroundClose,
                    backgroundTestPid);
                if (command == "status")
                    result = service.GetStatus("status");
                else if (command == "apply")
                    result = service.Apply();
                else if (command == "rollback")
                    result = service.Rollback();
                else
                {
                    result = new SetupResult();
                    result.command = command;
                    result.ok = false;
                    result.errorCode = 2;
                    result.message = "Неизвестная команда: " + command;
                }
            }
            catch (Exception ex)
            {
                result = new SetupResult();
                result.command = command;
                result.ok = false;
                result.errorCode = HelperService.CodeError;
                result.message = "Ошибка: " + ex.Message;
            }

            string json = JsonUtil.NewSerializer().Serialize(result);
            if (string.IsNullOrEmpty(resultPath))
            {
                try
                {
                    byte[] bytes = new UTF8Encoding(false).GetBytes(json + Environment.NewLine);
                    using (Stream stdout = Console.OpenStandardOutput())
                    {
                        stdout.Write(bytes, 0, bytes.Length);
                        stdout.Flush();
                    }
                }
                catch
                {
                    Console.WriteLine(json);
                }
            }
            else
            {
                try
                {
                    string fullPath = Path.GetFullPath(resultPath);
                    string dir = Path.GetDirectoryName(fullPath);
                    if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir))
                        Directory.CreateDirectory(dir);
                    File.WriteAllText(fullPath, json, new UTF8Encoding(false));
                }
                catch (Exception ex)
                {
                    Console.WriteLine("Не удалось записать результат: " + ex.Message);
                    return HelperService.CodeError;
                }
            }
            return result.errorCode;
        }

        private static Dictionary<string, string> ParseArguments(string[] args)
        {
            Dictionary<string, string> options = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            if (args == null) return options;
            for (int i = 0; i < args.Length; i++)
            {
                string arg = args[i];
                if (string.IsNullOrEmpty(arg) || !arg.StartsWith("--", StringComparison.Ordinal))
                    continue;
                string key = arg.Substring(2);
                if (key.Length == 0) continue;
                string value = "true";
                if (i + 1 < args.Length && args[i + 1] != null && !args[i + 1].StartsWith("--", StringComparison.Ordinal))
                {
                    value = args[i + 1];
                    i += 1;
                }
                options[key] = value;
            }
            return options;
        }

        private static string GetOption(Dictionary<string, string> options, string key)
        {
            string value;
            if (options.TryGetValue(key, out value)) return value;
            return null;
        }

        private static bool HasFlag(Dictionary<string, string> options, string key)
        {
            string value;
            if (!options.TryGetValue(key, out value)) return false;
            return string.Equals(value, "true", StringComparison.OrdinalIgnoreCase) || value == "1";
        }

        private static int GetIntOption(Dictionary<string, string> options, string key)
        {
            string value = GetOption(options, key);
            int number;
            if (!string.IsNullOrEmpty(value) && int.TryParse(value, out number) && number > 0)
                return number;
            return 0;
        }
    }
}
