// Ядро помощника Auto PiP: находит профили Chrome, включает разрешение
// "Автоматический показ картинки в картинке" по умолчанию и умеет откатывать.
// C# 5 / .NET Framework 4.8 (сборка встроенным csc.exe).
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Management;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace AutoPiPHelper
{
    public class SetupResult
    {
        public bool ok { get; set; }
        public int errorCode { get; set; }
        public string command { get; set; }
        public string message { get; set; }
        public bool chromeRunning { get; set; }
        public bool chromeBackground { get; set; }
        public bool rollbackAvailable { get; set; }
        public int changed { get; set; }
        public string statePath { get; set; }
        public List<Dictionary<string, object>> profiles { get; set; }
        public List<string> errors { get; set; }
        public List<string> backups { get; set; }

        public SetupResult()
        {
            profiles = new List<Dictionary<string, object>>();
            errors = new List<string>();
            backups = new List<string>();
        }
    }

    public class ChromeProfile
    {
        public string Channel;
        public string Name;
        public string Dir;
        public string PreferencesPath;
        public string Label
        {
            get { return Channel + " — " + Name; }
        }
    }

    public static class JsonUtil
    {
        public static JavaScriptSerializer NewSerializer()
        {
            JavaScriptSerializer serializer = new JavaScriptSerializer();
            serializer.MaxJsonLength = int.MaxValue;
            serializer.RecursionLimit = 1000;
            return serializer;
        }

        public static Dictionary<string, object> ReadObject(string path)
        {
            if (!File.Exists(path))
                throw new FileNotFoundException("Файл не найден", path);
            string text = File.ReadAllText(path, Encoding.UTF8);
            object parsed = NewSerializer().DeserializeObject(text);
            Dictionary<string, object> obj = parsed as Dictionary<string, object>;
            if (obj == null)
                throw new InvalidDataException("Ожидался JSON-объект");
            return obj;
        }

        public static void WriteAtomic(string path, object value)
        {
            string dir = Path.GetDirectoryName(path);
            if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir))
                Directory.CreateDirectory(dir);
            string json = NewSerializer().Serialize(value);
            string tmp = path + ".autopip.tmp";
            File.WriteAllText(tmp, json, new UTF8Encoding(false));
            try
            {
                if (File.Exists(path))
                {
                    try
                    {
                        File.Replace(tmp, path, null);
                    }
                    catch
                    {
                        File.Copy(tmp, path, true);
                        try { File.Delete(tmp); } catch { }
                    }
                }
                else
                {
                    File.Move(tmp, path);
                }
            }
            finally
            {
                if (File.Exists(tmp))
                {
                    try { File.Delete(tmp); } catch { }
                }
            }
        }

        public static Dictionary<string, object> AsDict(object value)
        {
            return value as Dictionary<string, object>;
        }

        public static bool HasKey(Dictionary<string, object> dict, string key)
        {
            return dict != null && dict.ContainsKey(key);
        }

        public static object GetValue(Dictionary<string, object> dict, string key)
        {
            if (dict == null || !dict.ContainsKey(key)) return null;
            return dict[key];
        }

        public static Dictionary<string, object> EnsureDict(Dictionary<string, object> parent, string key, string errorContext)
        {
            object value;
            if (!parent.TryGetValue(key, out value))
            {
                Dictionary<string, object> created = new Dictionary<string, object>();
                parent[key] = created;
                return created;
            }
            Dictionary<string, object> existing = value as Dictionary<string, object>;
            if (existing == null)
                throw new InvalidDataException("Неожиданная структура Preferences: " + errorContext + "." + key);
            return existing;
        }
    }

    public static class ChromeLocator
    {
        // Каналы Chrome и относительные пути к User Data внутри %LOCALAPPDATA%.
        private static readonly string[][] Channels = new string[][]
        {
            new string[] { "Chrome", @"Google\Chrome\User Data" },
            new string[] { "Chrome Beta", @"Google\Chrome Beta\User Data" },
            new string[] { "Chrome Dev", @"Google\Chrome Dev\User Data" },
            new string[] { "Chrome Canary", @"Google\Chrome SxS\User Data" },
            new string[] { "Chromium", @"Chromium\User Data" }
        };

        public static List<ChromeProfile> FindProfiles(string localAppData)
        {
            List<ChromeProfile> result = new List<ChromeProfile>();
            foreach (string[] channel in Channels)
            {
                string userData = Path.Combine(localAppData, channel[1]);
                if (!Directory.Exists(userData)) continue;

                string defaultDir = Path.Combine(userData, "Default");
                AddIfProfile(result, channel[0], "Default", defaultDir);

                List<string> profileDirs = new List<string>();
                try
                {
                    foreach (string dir in Directory.GetDirectories(userData, "Profile *"))
                        profileDirs.Add(dir);
                }
                catch { }
                profileDirs.Sort(CompareProfileDirs);
                foreach (string dir in profileDirs)
                    AddIfProfile(result, channel[0], Path.GetFileName(dir), dir);
            }
            return result;
        }

        private static void AddIfProfile(List<ChromeProfile> result, string channel, string name, string dir)
        {
            string prefs = Path.Combine(dir, "Preferences");
            if (!File.Exists(prefs)) return;
            ChromeProfile profile = new ChromeProfile();
            profile.Channel = channel;
            profile.Name = name;
            profile.Dir = dir;
            profile.PreferencesPath = prefs;
            result.Add(profile);
        }

        private static int CompareProfileDirs(string a, string b)
        {
            int na = ExtractProfileNumber(Path.GetFileName(a));
            int nb = ExtractProfileNumber(Path.GetFileName(b));
            if (na != nb) return na.CompareTo(nb);
            return string.Compare(a, b, StringComparison.OrdinalIgnoreCase);
        }

        private static int ExtractProfileNumber(string name)
        {
            if (name == null) return int.MaxValue;
            string prefix = "Profile ";
            if (!name.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) return int.MaxValue;
            int value;
            if (int.TryParse(name.Substring(prefix.Length), NumberStyles.Integer, CultureInfo.InvariantCulture, out value))
                return value;
            return int.MaxValue;
        }
    }

    public class HelperService
    {
        public const int CodeOk = 0;
        public const int CodeError = 1;
        public const int CodeChromeRunning = 3;
        public const int CodeNoProfiles = 4;
        public const int CodeNothingToRollback = 5;

        private readonly string localAppData;
        private readonly bool skipChromeCheck;
        private readonly bool forceChromeRunning;
        private readonly string chromeRunningFile;
        private readonly bool allowBackgroundClose;
        private readonly int backgroundTestPid;

        public HelperService(string localAppData, bool skipChromeCheck, bool forceChromeRunning)
            : this(localAppData, skipChromeCheck, forceChromeRunning, null, false, 0)
        {
        }

        public HelperService(string localAppData, bool skipChromeCheck, bool forceChromeRunning, string chromeRunningFile)
            : this(localAppData, skipChromeCheck, forceChromeRunning, chromeRunningFile, false, 0)
        {
        }

        public HelperService(
            string localAppData,
            bool skipChromeCheck,
            bool forceChromeRunning,
            string chromeRunningFile,
            bool allowBackgroundClose,
            int backgroundTestPid)
        {
            this.localAppData = localAppData;
            this.skipChromeCheck = skipChromeCheck;
            this.forceChromeRunning = forceChromeRunning;
            this.chromeRunningFile = chromeRunningFile;
            this.allowBackgroundClose = allowBackgroundClose;
            this.backgroundTestPid = backgroundTestPid;
        }

        private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

        private class ChromeProcItem
        {
            public int Pid;
            public int ParentPid;
            public string Path;
            public string CommandLine;
        }

        private class ChromeScan
        {
            public List<ChromeProcItem> Processes = new List<ChromeProcItem>();
            public HashSet<int> AllPids = new HashSet<int>();
            public HashSet<int> KillPids = new HashSet<int>();
            public bool VisibleWindow;
            public bool HasClosableRoots;
        }

        public string LocalAppData { get { return localAppData; } }
        public string HelperDir { get { return Path.Combine(localAppData, "AutoPiP-Setup"); } }
        public string StatePath { get { return Path.Combine(HelperDir, "state.json"); } }
        public string BackupDir { get { return Path.Combine(HelperDir, "backups"); } }

        public bool IsChromeRunning()
        {
            if (forceChromeRunning) return true;
            if (skipChromeCheck) return false;
            if (!string.IsNullOrEmpty(chromeRunningFile)) return File.Exists(chromeRunningFile);
            if (backgroundTestPid > 0) return TestProcessHasVisibleWindow(backgroundTestPid);
            if (allowBackgroundClose) return HasVisibleChromeWindow();
            return HasAnyChromeProcess();
        }

        private static bool HasAnyChromeProcess()
        {
            string[] names = new string[] { "chrome", "chrome_proxy", "chromium" };
            foreach (string name in names)
            {
                try
                {
                    Process[] processes = Process.GetProcessesByName(name);
                    if (processes.Length > 0)
                    {
                        foreach (Process p in processes) p.Dispose();
                        return true;
                    }
                }
                catch { }
            }
            return false;
        }

        private static bool HasVisibleChromeWindow()
        {
            string[] names = new string[] { "chrome", "chrome_proxy", "chromium" };
            foreach (string name in names)
            {
                Process[] processes;
                try { processes = Process.GetProcessesByName(name); }
                catch { continue; }
                foreach (Process p in processes)
                {
                    try
                    {
                        if (p.MainWindowHandle != IntPtr.Zero) return true;
                    }
                    catch { }
                    finally { p.Dispose(); }
                }
            }
            return false;
        }

        private static bool TestProcessHasVisibleWindow(int pid)
        {
            try
            {
                using (Process p = Process.GetProcessById(pid))
                    return !p.HasExited && p.MainWindowHandle != IntPtr.Zero;
            }
            catch { return false; }
        }

        public SetupResult GetStatus(string command)
        {
            SetupResult result = new SetupResult();
            result.command = command ?? "status";
            result.chromeRunning = IsChromeRunning();
            if (allowBackgroundClose && !result.chromeRunning)
            {
                ChromeScan scan = ScanChromeProcesses();
                if (scan == null)
                    result.chromeRunning = HasAnyChromeProcess();
                else if (scan.VisibleWindow)
                    result.chromeRunning = true;
                else if (scan.HasClosableRoots)
                    result.chromeBackground = true;
            }
            result.statePath = StatePath;
            try
            {
                Dictionary<string, object> state;
                Dictionary<string, object> entries;
                LoadState(out state, out entries);
                result.rollbackAvailable = entries.Count > 0;
            }
            catch (Exception ex)
            {
                result.rollbackAvailable = false;
                result.errors.Add("Не удалось прочитать файл состояния помощника: " + ex.Message);
            }
            PopulateProfiles(result);
            result.ok = result.errors.Count == 0;
            result.errorCode = result.ok ? CodeOk : CodeError;
            result.message = result.ok ? "Состояние получено." : string.Join("; ", result.errors.ToArray());
            return result;
        }

        private SetupResult EnsureChromeReady(string command)
        {
            if (IsChromeRunning()) return ChromeRunningResult(command);
            if (!allowBackgroundClose) return null;
            if (skipChromeCheck || forceChromeRunning || !string.IsNullOrEmpty(chromeRunningFile)) return null;
            ChromeScan scan = ScanChromeProcesses();
            if (scan == null)
            {
                if (backgroundTestPid > 0 || HasAnyChromeProcess())
                    return ChromeCloseFailedResult(command, "Не удалось проверить процессы Chrome" + (string.IsNullOrEmpty(lastScanError) ? "." : ": " + lastScanError + ".") + " Повторите попытку.");
                return null;
            }
            if (scan.VisibleWindow) return ChromeRunningResult(command);
            if (!scan.HasClosableRoots) return null;
            return CloseBackgroundChrome(scan, command);
        }

        private SetupResult CloseBackgroundChrome(ChromeScan initial, string command)
        {
            HashSet<int> toKill = new HashSet<int>(initial.KillPids);
            DateTime deadline = DateTime.UtcNow.AddSeconds(8);
            while (true)
            {
                ChromeScan current = ScanChromeProcesses();
                if (current == null)
                    return ChromeCloseFailedResult(command, "Не удалось проверить процессы Chrome" + (string.IsNullOrEmpty(lastScanError) ? "." : ": " + lastScanError + ".") + " Повторите попытку.");
                if (current.VisibleWindow) return ChromeRunningResult(command);
                foreach (int pid in current.KillPids) toKill.Add(pid);
                foreach (int pid in toKill)
                {
                    try
                    {
                        using (Process p = Process.GetProcessById(pid))
                        {
                            if (!p.HasExited) p.Kill();
                        }
                    }
                    catch { }
                }
                Thread.Sleep(150);
                current = ScanChromeProcesses();
                if (current == null)
                    return ChromeCloseFailedResult(command, "Не удалось проверить процессы Chrome" + (string.IsNullOrEmpty(lastScanError) ? "." : ": " + lastScanError + ".") + " Повторите попытку.");
                if (current.VisibleWindow) return ChromeRunningResult(command);
                bool anyAlive = false;
                foreach (int pid in toKill)
                {
                    if (current.AllPids.Contains(pid)) { anyAlive = true; break; }
                }
                if (!anyAlive && !current.HasClosableRoots)
                {
                    Thread.Sleep(150);
                    return null;
                }
                if (DateTime.UtcNow >= deadline)
                    return ChromeCloseFailedResult(command, "Chrome работает в фоне (без окон), но не удалось его закрыть. Завершите Chrome через диспетчер задач и повторите.");
            }
        }

        private SetupResult ChromeCloseFailedResult(string command, string message)
        {
            SetupResult result = GetStatus(command);
            result.ok = false;
            result.errorCode = CodeError;
            result.command = command;
            result.message = message;
            return result;
        }

        private string lastScanError = "";

        private List<ChromeProcItem> QueryChromeProcessesViaWmi()
        {
            List<ChromeProcItem> all = new List<ChromeProcItem>();
            using (ManagementObjectSearcher searcher = new ManagementObjectSearcher(
                "SELECT ProcessId, ParentProcessId, ExecutablePath, CommandLine FROM Win32_Process WHERE Name='chrome.exe' OR Name='chrome_proxy.exe' OR Name='chromium.exe'"))
            using (ManagementObjectCollection results = searcher.Get())
            {
                foreach (ManagementObject obj in results)
                {
                    try
                    {
                        object pidObj = obj["ProcessId"];
                        if (pidObj == null) continue;
                        ChromeProcItem item = new ChromeProcItem();
                        item.Pid = Convert.ToInt32(pidObj, CultureInfo.InvariantCulture);
                        object ppidObj = obj["ParentProcessId"];
                        item.ParentPid = ppidObj == null ? 0 : Convert.ToInt32(ppidObj, CultureInfo.InvariantCulture);
                        item.Path = obj["ExecutablePath"] as string;
                        item.CommandLine = obj["CommandLine"] as string;
                        all.Add(item);
                    }
                    catch { }
                }
            }
            return all;
        }

        private ChromeScan ScanChromeProcesses()
        {
            lastScanError = "";
            List<ChromeProcItem> all = null;
            string queryError = null;
            Thread worker = new Thread(delegate()
            {
                try { all = QueryChromeProcessesViaWmi(); }
                catch (Exception ex) { queryError = ex.Message; }
            });
            worker.IsBackground = true;
            try { worker.SetApartmentState(ApartmentState.MTA); } catch { }
            worker.Start();
            if (!worker.Join(6000))
            {
                lastScanError = "превышено время проверки процессов";
                return null;
            }
            if (all == null)
            {
                lastScanError = string.IsNullOrEmpty(queryError) ? "не удалось получить список процессов" : queryError;
                return null;
            }

            List<ChromeProcItem> items = all;
            HashSet<int> rootPids = new HashSet<int>();
            if (backgroundTestPid > 0)
            {
                Dictionary<int, ChromeProcItem> byPid = new Dictionary<int, ChromeProcItem>();
                foreach (ChromeProcItem item in all) byPid[item.Pid] = item;
                if (!byPid.ContainsKey(backgroundTestPid))
                {
                    items = new List<ChromeProcItem>();
                }
                else
                {
                    HashSet<int> keep = new HashSet<int>();
                    keep.Add(backgroundTestPid);
                    bool changed = true;
                    while (changed)
                    {
                        changed = false;
                        foreach (ChromeProcItem item in all)
                        {
                            if (!keep.Contains(item.Pid) && keep.Contains(item.ParentPid))
                            {
                                keep.Add(item.Pid);
                                changed = true;
                            }
                        }
                    }
                    List<ChromeProcItem> filtered = new List<ChromeProcItem>();
                    foreach (ChromeProcItem item in all)
                        if (keep.Contains(item.Pid)) filtered.Add(item);
                    items = filtered;
                    rootPids.Add(backgroundTestPid);
                }
            }
            else
            {
                foreach (ChromeProcItem item in items)
                {
                    if (IsClosableChromeRoot(item)) rootPids.Add(item.Pid);
                }
            }

            ChromeScan scan = new ChromeScan();
            scan.Processes = items;
            foreach (ChromeProcItem item in items) scan.AllPids.Add(item.Pid);
            scan.HasClosableRoots = rootPids.Count > 0;
            scan.VisibleWindow = HasVisibleChromeWindowForPids(scan.AllPids);
            if (scan.HasClosableRoots)
            {
                foreach (int root in rootPids) scan.KillPids.Add(root);
                bool changed = true;
                while (changed)
                {
                    changed = false;
                    foreach (ChromeProcItem item in items)
                    {
                        if (!scan.KillPids.Contains(item.Pid) && scan.KillPids.Contains(item.ParentPid))
                        {
                            scan.KillPids.Add(item.Pid);
                            changed = true;
                        }
                    }
                }
            }
            return scan;
        }

        private static bool IsClosableChromeRoot(ChromeProcItem item)
        {
            if (item == null || string.IsNullOrEmpty(item.Path) || string.IsNullOrEmpty(item.CommandLine))
                return false;
            if (IsUnderTemp(item.Path)) return false;
            string cmd = item.CommandLine;
            if (cmd.IndexOf("--type=", StringComparison.OrdinalIgnoreCase) >= 0) return false;
            if (cmd.IndexOf("--headless", StringComparison.OrdinalIgnoreCase) >= 0) return false;
            if (cmd.IndexOf("--user-data-dir", StringComparison.OrdinalIgnoreCase) >= 0) return false;
            return true;
        }

        private static bool IsUnderTemp(string path)
        {
            try
            {
                string temp = Path.GetTempPath().TrimEnd('\\').ToLowerInvariant();
                string full = Path.GetFullPath(path).TrimEnd('\\').ToLowerInvariant();
                return full == temp || full.StartsWith(temp + "\\");
            }
            catch { return true; }
        }

        private static bool HasVisibleChromeWindowForPids(HashSet<int> pids)
        {
            if (pids == null || pids.Count == 0) return false;
            bool visible = false;
            try
            {
                EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
                {
                    try
                    {
                        if (!IsWindowVisible(hWnd)) return true;
                        uint pid;
                        GetWindowThreadProcessId(hWnd, out pid);
                        if (!pids.Contains((int)pid)) return true;
                        StringBuilder cls = new StringBuilder(256);
                        GetClassName(hWnd, cls, cls.Capacity);
                        if (cls.ToString().StartsWith("Chrome_", StringComparison.OrdinalIgnoreCase))
                        {
                            visible = true;
                            return false;
                        }
                    }
                    catch { }
                    return true;
                }, IntPtr.Zero);
            }
            catch { }
            return visible;
        }

        public SetupResult Apply()
        {
            SetupResult busy = EnsureChromeReady("apply");
            if (busy != null) return busy;

            SetupResult result = new SetupResult();
            result.command = "apply";
            result.chromeRunning = false;
            result.statePath = StatePath;

            List<ChromeProfile> discovered = ChromeLocator.FindProfiles(localAppData);
            if (discovered.Count == 0)
            {
                result.errorCode = CodeNoProfiles;
                result.message = "Профиль Chrome не найден. Запустите Chrome хотя бы один раз, закройте его и повторите.";
                result.rollbackAvailable = HasRollbackEntries();
                return result;
            }

            Dictionary<string, object> state;
            Dictionary<string, object> entries;
            try
            {
                LoadState(out state, out entries);
            }
            catch (Exception ex)
            {
                result.errorCode = CodeError;
                result.message = "Не удалось прочитать файл состояния помощника: " + ex.Message;
                result.errors.Add(ex.Message);
                return result;
            }

            // Сначала читаем и проверяем все профили: при ошибке не меняем ничего.
            List<ProfilePlan> plans = new List<ProfilePlan>();
            foreach (ChromeProfile profile in discovered)
            {
                try
                {
                    Dictionary<string, object> root = JsonUtil.ReadObject(profile.PreferencesPath);
                    ValidateAutoPipStructure(root);
                    ProfilePlan plan = new ProfilePlan();
                    plan.Profile = profile;
                    plan.Root = root;
                    bool hasKey;
                    object value;
                    GetAutoPip(root, out hasKey, out value);
                    plan.HasKey = hasKey;
                    plan.Value = value;
                    plans.Add(plan);
                }
                catch (Exception ex)
                {
                    result.errors.Add(profile.Label + ": " + ex.Message);
                }
            }
            if (result.errors.Count > 0)
            {
                result.errorCode = CodeError;
                result.message = "Не удалось прочитать настройки Chrome — ничего не изменено. " + string.Join("; ", result.errors.ToArray());
                return result;
            }
            busy = EnsureChromeReady("apply");
            if (busy != null) return busy;

            List<ProfilePlan> toWrite = new List<ProfilePlan>();
            bool stateChanged = false;
            foreach (ProfilePlan plan in plans)
            {
                string key = NormalizePath(plan.Profile.PreferencesPath);
                bool tracked = entries.ContainsKey(key);
                bool enabled = plan.HasKey && IsEnabledValue(plan.Value);
                plan.Tracked = tracked;
                if (!tracked)
                {
                    if (enabled)
                    {
                        // Разрешение уже стояло до помощника — не присваиваем его,
                        // чтобы откат не снял пользовательскую настройку.
                        plan.Skip = true;
                        continue;
                    }
                    bool hadProfile = plan.Root.ContainsKey("profile");
                    Dictionary<string, object> profileObj = JsonUtil.AsDict(JsonUtil.GetValue(plan.Root, "profile"));
                    bool hadDefaultContentSettings = profileObj != null
                        && profileObj.ContainsKey("default_content_setting_values");
                    Dictionary<string, object> entry = new Dictionary<string, object>();
                    entry["channel"] = plan.Profile.Channel;
                    entry["name"] = plan.Profile.Name;
                    entry["hadKey"] = plan.HasKey;
                    entry["previousValue"] = plan.HasKey ? plan.Value : null;
                    entry["hadProfile"] = hadProfile;
                    entry["hadDefaultContentSettings"] = hadDefaultContentSettings;
                    entry["appliedAt"] = DateTime.Now.ToString("yyyy-MM-ddTHH:mm:ss", CultureInfo.InvariantCulture);
                    entries[key] = entry;
                    stateChanged = true;
                }
                if (!enabled)
                {
                    plan.NeedsWrite = true;
                    toWrite.Add(plan);
                }
            }

            if (stateChanged)
            {
                try
                {
                    SaveState(state, entries);
                }
                catch (Exception ex)
                {
                    result.errorCode = CodeError;
                    result.message = "Не удалось сохранить состояние помощника: " + ex.Message;
                    result.errors.Add(ex.Message);
                    return result;
                }
            }

            foreach (ProfilePlan plan in toWrite)
            {
                try
                {
                    string backup = BackupProfile(plan.Profile);
                    if (!string.IsNullOrEmpty(backup)) result.backups.Add(backup);
                    SetAutoPip(plan.Root, 1);
                    JsonUtil.WriteAtomic(plan.Profile.PreferencesPath, plan.Root);
                    result.changed += 1;
                }
                catch (Exception ex)
                {
                    result.errors.Add(plan.Profile.Label + ": " + ex.Message);
                }
            }

            FillPostStatus(result);
            result.rollbackAvailable = HasRollbackEntries();
            if (result.errors.Count == 0)
            {
                result.ok = true;
                result.errorCode = CodeOk;
                result.message = result.changed > 0
                    ? "Готово: разрешение включено для всех сайтов."
                    : "Уже включено — менять ничего не нужно.";
            }
            else
            {
                result.ok = false;
                result.errorCode = CodeError;
                result.message = "Не всё удалось изменить: " + string.Join("; ", result.errors.ToArray());
            }
            return result;
        }

        public SetupResult Rollback()
        {
            SetupResult busy = EnsureChromeReady("rollback");
            if (busy != null) return busy;

            SetupResult result = new SetupResult();
            result.command = "rollback";
            result.chromeRunning = false;
            result.statePath = StatePath;

            Dictionary<string, object> state;
            Dictionary<string, object> entries;
            try
            {
                LoadState(out state, out entries);
            }
            catch (Exception ex)
            {
                result.errorCode = CodeError;
                result.message = "Не удалось прочитать файл состояния помощника: " + ex.Message;
                result.errors.Add(ex.Message);
                return result;
            }

            if (entries.Count == 0)
            {
                result.errorCode = CodeNothingToRollback;
                result.message = "Откатывать нечего: помощник ещё не менял настройки.";
                FillPostStatus(result);
                result.rollbackAvailable = false;
                return result;
            }

            // Сначала разбираем все существующие файлы; при ошибке не трогаем ни один.
            List<RollbackPlan> plans = new List<RollbackPlan>();
            List<string> missingKeys = new List<string>();
            foreach (KeyValuePair<string, object> pair in entries)
            {
                Dictionary<string, object> entry = pair.Value as Dictionary<string, object>;
                if (entry == null)
                {
                    result.errors.Add("Повреждена запись состояния: " + pair.Key);
                    continue;
                }
                string prefsPath = pair.Key;
                if (!File.Exists(prefsPath))
                {
                    missingKeys.Add(pair.Key);
                    continue;
                }
                RollbackPlan plan = new RollbackPlan();
                plan.Key = pair.Key;
                plan.PreferencesPath = prefsPath;
                plan.Entry = entry;
                plan.HadKey = Convert.ToBoolean(entry["hadKey"], CultureInfo.InvariantCulture);
                plan.PreviousValue = entry.ContainsKey("previousValue") ? entry["previousValue"] : null;
                if (entry.ContainsKey("hadProfile"))
                    plan.HadProfile = Convert.ToBoolean(entry["hadProfile"], CultureInfo.InvariantCulture);
                if (entry.ContainsKey("hadDefaultContentSettings"))
                    plan.HadDefaultContentSettings = Convert.ToBoolean(entry["hadDefaultContentSettings"], CultureInfo.InvariantCulture);
                plan.Label = (entry.ContainsKey("channel") ? Convert.ToString(entry["channel"], CultureInfo.InvariantCulture) : "Chrome")
                    + " — " + (entry.ContainsKey("name") ? Convert.ToString(entry["name"], CultureInfo.InvariantCulture) : "Default");
                try
                {
                    plan.Root = JsonUtil.ReadObject(prefsPath);
                    ValidateAutoPipStructure(plan.Root);
                    bool hasKey;
                    object value;
                    GetAutoPip(plan.Root, out hasKey, out value);
                    plan.CurrentHasKey = hasKey;
                    plan.CurrentValue = value;
                    plans.Add(plan);
                }
                catch (Exception ex)
                {
                    result.errors.Add(plan.Label + ": " + ex.Message);
                }
            }

            if (result.errors.Count > 0)
            {
                result.errorCode = CodeError;
                result.message = "Не удалось прочитать настройки Chrome — ничего не изменено. " + string.Join("; ", result.errors.ToArray());
                return result;
            }
            busy = EnsureChromeReady("rollback");
            if (busy != null) return busy;

            foreach (RollbackPlan plan in plans)
            {
                try
                {
                    if (plan.HadKey)
                    {
                        if (!plan.CurrentHasKey || !ValuesEqual(plan.CurrentValue, plan.PreviousValue))
                        {
                            string backup = BackupPath(plan.PreferencesPath, plan.Label);
                            if (!string.IsNullOrEmpty(backup)) result.backups.Add(backup);
                            SetAutoPip(plan.Root, plan.PreviousValue);
                            CleanupCreatedContainers(plan.Root, plan.HadProfile, plan.HadDefaultContentSettings);
                            JsonUtil.WriteAtomic(plan.PreferencesPath, plan.Root);
                            result.changed += 1;
                        }
                    }
                    else
                    {
                        if (plan.CurrentHasKey)
                        {
                            string backup = BackupPath(plan.PreferencesPath, plan.Label);
                            if (!string.IsNullOrEmpty(backup)) result.backups.Add(backup);
                            RemoveAutoPip(plan.Root);
                            CleanupCreatedContainers(plan.Root, plan.HadProfile, plan.HadDefaultContentSettings);
                            JsonUtil.WriteAtomic(plan.PreferencesPath, plan.Root);
                            result.changed += 1;
                        }
                    }
                    entries.Remove(plan.Key);
                }
                catch (Exception ex)
                {
                    result.errors.Add(plan.Label + ": " + ex.Message);
                }
            }
            foreach (string missing in missingKeys) entries.Remove(missing);

            try
            {
                SaveState(state, entries);
            }
            catch (Exception ex)
            {
                result.errors.Add("state.json: " + ex.Message);
            }

            FillPostStatus(result);
            result.rollbackAvailable = HasRollbackEntries();
            if (result.errors.Count == 0)
            {
                result.ok = true;
                result.errorCode = CodeOk;
                result.message = "Готово: настройка откачена.";
            }
            else
            {
                result.ok = false;
                result.errorCode = CodeError;
                result.message = "Не всё удалось откатить: " + string.Join("; ", result.errors.ToArray());
            }
            return result;
        }

        private SetupResult ChromeRunningResult(string command)
        {
            SetupResult result = GetStatus(command);
            result.ok = false;
            result.errorCode = CodeChromeRunning;
            result.command = command;
            result.chromeRunning = true;
            result.chromeBackground = false;
            result.message = "Chrome сейчас запущен. Полностью закройте все окна Chrome и повторите.";
            return result;
        }

        private void FillPostStatus(SetupResult result)
        {
            SetupResult status = GetStatus(result.command);
            result.profiles = status.profiles;
            result.rollbackAvailable = status.rollbackAvailable;
            result.chromeRunning = status.chromeRunning;
            result.chromeBackground = status.chromeBackground;
        }

        private void PopulateProfiles(SetupResult result)
        {
            result.profiles.Clear();
            List<ChromeProfile> profiles = ChromeLocator.FindProfiles(localAppData);
            if (profiles.Count == 0)
            {
                result.errors.Add("Профили Chrome не найдены.");
                return;
            }
            foreach (ChromeProfile profile in profiles)
            {
                Dictionary<string, object> info = new Dictionary<string, object>();
                info["channel"] = profile.Channel;
                info["name"] = profile.Name;
                info["label"] = profile.Label;
                info["path"] = profile.PreferencesPath;
                info["error"] = "";
                try
                {
                    Dictionary<string, object> root = JsonUtil.ReadObject(profile.PreferencesPath);
                    ValidateAutoPipStructure(root);
                    bool hasKey;
                    object value;
                    GetAutoPip(root, out hasKey, out value);
                    bool enabled = hasKey && IsEnabledValue(value);
                    info["hasKey"] = hasKey;
                    info["value"] = value;
                    info["enabled"] = enabled;
                    if (enabled)
                        info["status"] = "включено";
                    else if (!hasKey)
                        info["status"] = "не включено (Chrome спрашивает по умолчанию)";
                    else
                        info["status"] = "другое значение: " + Convert.ToString(value, CultureInfo.InvariantCulture);
                }
                catch (Exception ex)
                {
                    info["hasKey"] = false;
                    info["value"] = null;
                    info["enabled"] = false;
                    info["error"] = ex.Message;
                    info["status"] = "ошибка чтения: " + ex.Message;
                    result.errors.Add(profile.Label + ": " + ex.Message);
                }
                result.profiles.Add(info);
            }
        }

        private bool HasRollbackEntries()
        {
            try
            {
                Dictionary<string, object> state;
                Dictionary<string, object> entries;
                LoadState(out state, out entries);
                return entries.Count > 0;
            }
            catch
            {
                return false;
            }
        }

        private void LoadState(out Dictionary<string, object> state, out Dictionary<string, object> entries)
        {
            if (!File.Exists(StatePath))
            {
                state = new Dictionary<string, object>();
                state["version"] = 1;
                entries = new Dictionary<string, object>();
                state["profiles"] = entries;
                return;
            }
            state = JsonUtil.ReadObject(StatePath);
            object entriesObj;
            if (!state.TryGetValue("profiles", out entriesObj))
            {
                entries = new Dictionary<string, object>();
                state["profiles"] = entries;
                return;
            }
            entries = entriesObj as Dictionary<string, object>;
            if (entries == null)
                throw new InvalidDataException("Повреждён state.json: profiles не объект");
        }

        private void SaveState(Dictionary<string, object> state, Dictionary<string, object> entries)
        {
            state["version"] = 1;
            state["profiles"] = entries;
            JsonUtil.WriteAtomic(StatePath, state);
        }

        private string BackupProfile(ChromeProfile profile)
        {
            return BackupPath(profile.PreferencesPath, profile.Label);
        }

        private string BackupPath(string preferencesPath, string label)
        {
            if (!Directory.Exists(BackupDir)) Directory.CreateDirectory(BackupDir);
            string safe = SanitizeFileName(label);
            string stamp = DateTime.Now.ToString("yyyyMMdd-HHmmss-fff", CultureInfo.InvariantCulture);
            string target = Path.Combine(BackupDir, "Preferences_" + safe + "_" + stamp + ".json");
            int counter = 1;
            while (File.Exists(target))
            {
                target = Path.Combine(BackupDir, "Preferences_" + safe + "_" + stamp + "_" + counter + ".json");
                counter += 1;
            }
            File.Copy(preferencesPath, target, false);
            return target;
        }

        private static string SanitizeFileName(string value)
        {
            if (string.IsNullOrEmpty(value)) return "Chrome";
            char[] invalid = Path.GetInvalidFileNameChars();
            StringBuilder sb = new StringBuilder();
            foreach (char c in value)
            {
                if (Array.IndexOf(invalid, c) >= 0 || char.IsWhiteSpace(c)) sb.Append('_');
                else sb.Append(c);
            }
            return sb.ToString();
        }

        private static string NormalizePath(string path)
        {
            return Path.GetFullPath(path);
        }

        private static bool TryToInt(object value, out int number)
        {
            number = 0;
            if (value == null) return false;
            try
            {
                if (value is bool) return false;
                number = Convert.ToInt32(value, CultureInfo.InvariantCulture);
                return true;
            }
            catch
            {
                return false;
            }
        }

        private static bool IsEnabledValue(object value)
        {
            int number;
            return TryToInt(value, out number) && number == 1;
        }

        private static bool ValuesEqual(object a, object b)
        {
            if (a == null && b == null) return true;
            if (a == null || b == null) return false;
            int ia, ib;
            if (TryToInt(a, out ia) && TryToInt(b, out ib)) return ia == ib;
            return object.Equals(a, b);
        }

        private static void ValidateAutoPipStructure(Dictionary<string, object> root)
        {
            object profileObj;
            if (!root.TryGetValue("profile", out profileObj)) return;
            Dictionary<string, object> profile = profileObj as Dictionary<string, object>;
            if (profile == null)
                throw new InvalidDataException("Поле profile в Preferences не является объектом.");
            object defaultsObj;
            if (!profile.TryGetValue("default_content_setting_values", out defaultsObj)) return;
            if (!(defaultsObj is Dictionary<string, object>))
                throw new InvalidDataException("Поле profile.default_content_setting_values в Preferences не является объектом.");
        }

        private static void GetAutoPip(Dictionary<string, object> root, out bool hasKey, out object value)
        {
            hasKey = false;
            value = null;
            Dictionary<string, object> profile = JsonUtil.AsDict(JsonUtil.GetValue(root, "profile"));
            if (profile == null) return;
            Dictionary<string, object> defaults = JsonUtil.AsDict(JsonUtil.GetValue(profile, "default_content_setting_values"));
            if (defaults == null) return;
            if (defaults.TryGetValue("auto_picture_in_picture", out value))
                hasKey = true;
        }

        private static void SetAutoPip(Dictionary<string, object> root, object value)
        {
            Dictionary<string, object> profile = JsonUtil.EnsureDict(root, "profile", "root");
            Dictionary<string, object> defaults = JsonUtil.EnsureDict(profile, "default_content_setting_values", "profile");
            defaults["auto_picture_in_picture"] = value;
        }

        private static void RemoveAutoPip(Dictionary<string, object> root)
        {
            Dictionary<string, object> profile = JsonUtil.AsDict(JsonUtil.GetValue(root, "profile"));
            if (profile == null) return;
            Dictionary<string, object> defaults = JsonUtil.AsDict(JsonUtil.GetValue(profile, "default_content_setting_values"));
            if (defaults == null) return;
            defaults.Remove("auto_picture_in_picture");
        }

        private static void CleanupCreatedContainers(
            Dictionary<string, object> root,
            bool hadProfile,
            bool hadDefaultContentSettings)
        {
            if (!hadDefaultContentSettings)
            {
                Dictionary<string, object> profile = JsonUtil.AsDict(JsonUtil.GetValue(root, "profile"));
                if (profile != null)
                {
                    Dictionary<string, object> defaults = JsonUtil.AsDict(JsonUtil.GetValue(profile, "default_content_setting_values"));
                    if (defaults != null && defaults.Count == 0) profile.Remove("default_content_setting_values");
                }
            }
            if (!hadProfile)
            {
                Dictionary<string, object> profile = JsonUtil.AsDict(JsonUtil.GetValue(root, "profile"));
                if (profile != null && profile.Count == 0) root.Remove("profile");
            }
        }

        private class ProfilePlan
        {
            public ChromeProfile Profile;
            public Dictionary<string, object> Root;
            public bool HasKey;
            public object Value;
            public bool Tracked;
            public bool Skip;
            public bool NeedsWrite;
        }

        private class RollbackPlan
        {
            public string Key;
            public string Label;
            public string PreferencesPath;
            public Dictionary<string, object> Root;
            public Dictionary<string, object> Entry;
            public bool HadKey;
            public object PreviousValue;
            public bool HadProfile = true;
            public bool HadDefaultContentSettings = true;
            public bool CurrentHasKey;
            public object CurrentValue;
        }
    }
}
