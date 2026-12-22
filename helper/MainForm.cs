// Окно помощника: объясняет, зачем он нужен, показывает состояние профилей
// Chrome и умеет применить/откатить разрешение авто-PiP без консоли.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Windows.Forms;

namespace AutoPiPHelper
{
    public class MainForm : Form
    {
        private static readonly Color SuccessFore = Color.FromArgb(20, 105, 48);
        private static readonly Color SuccessBack = Color.FromArgb(232, 247, 237);
        private static readonly Color ErrorFore = Color.FromArgb(165, 35, 35);
        private static readonly Color ErrorBack = Color.FromArgb(253, 236, 236);
        private static readonly Color InfoFore = Color.FromArgb(38, 63, 110);
        private static readonly Color InfoBack = Color.FromArgb(237, 242, 252);
        private static readonly Color OkColor = Color.FromArgb(20, 115, 55);
        private static readonly Color WarnColor = Color.FromArgb(175, 88, 15);
        private static readonly Color MutedColor = Color.FromArgb(100, 108, 118);

        private readonly HelperService service;
        private readonly TableLayoutPanel root;
        private readonly Label introLabel;
        private readonly Label chromeStatusLabel;
        private readonly Label permissionLabel;
        private readonly Label rollbackLabel;
        private readonly Label messageLabel;
        private readonly ListView profilesView;
        private readonly LinkLabel backupsLink;
        private readonly Button refreshButton;
        private readonly Button applyButton;
        private readonly Button rollbackButton;
        private readonly Button closeButton;
        private readonly Timer statusTimer;

        private string pendingAction;
        private bool lastChromeRunning;
        private int wrapWidth;

        public MainForm(HelperService service)
        {
            this.service = service;
            Name = "MainForm";
            Text = "Auto PiP — помощник настройки";
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = new Size(700, 600);
            MinimumSize = new Size(640, 540);
            AutoScaleMode = AutoScaleMode.Font;
            Font = new Font("Segoe UI", 9.75F, FontStyle.Regular, GraphicsUnit.Point);
            Padding = new Padding(16);
            try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }

            root = new TableLayoutPanel();
            root.Dock = DockStyle.Fill;
            root.ColumnCount = 1;
            root.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100F));
            root.RowCount = 7;
            root.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            root.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            root.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            root.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            root.RowStyles.Add(new RowStyle(SizeType.Percent, 100F));
            root.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            root.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            Controls.Add(root);

            Label titleLabel = new Label();
            titleLabel.Text = "Auto PiP — настройка для всех сайтов";
            titleLabel.Font = new Font("Segoe UI", 15F, FontStyle.Bold, GraphicsUnit.Point);
            titleLabel.AutoSize = true;
            titleLabel.Margin = new Padding(0, 0, 0, 6);
            root.Controls.Add(titleLabel, 0, 0);

            introLabel = new Label();
            introLabel.Text =
                "Chrome не даёт расширению самому включить авто-PiP для всех сайтов. " +
                "Этот помощник один раз включает нужное разрешение во всех профилях Chrome — права администратора не нужны.\r\n\r\n" +
                "1. Полностью закройте Chrome (все окна).\r\n" +
                "2. Нажмите «Применить» — если Chrome ещё был открыт, настройка применится сама, как только он закроется.\r\n" +
                "3. Откройте Chrome и смотрите видео — при переходе на другую вкладку оно само откроется в окне PiP.";
            introLabel.AutoSize = true;
            introLabel.MaximumSize = new Size(640, 0);
            introLabel.Margin = new Padding(0, 0, 0, 10);
            root.Controls.Add(introLabel, 0, 1);

            GroupBox statusBox = new GroupBox();
            statusBox.Text = "Состояние";
            statusBox.AutoSize = true;
            statusBox.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            statusBox.Dock = DockStyle.Fill;
            statusBox.Margin = new Padding(0, 0, 0, 8);
            statusBox.Padding = new Padding(10, 4, 10, 8);
            root.Controls.Add(statusBox, 0, 2);

            TableLayoutPanel statusLayout = new TableLayoutPanel();
            statusLayout.Dock = DockStyle.Top;
            statusLayout.AutoSize = true;
            statusLayout.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            statusLayout.ColumnCount = 1;
            statusLayout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100F));
            statusLayout.RowCount = 3;
            statusLayout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            statusLayout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            statusLayout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            statusBox.Controls.Add(statusLayout);

            chromeStatusLabel = new Label();
            chromeStatusLabel.Name = "chromeStatus";
            chromeStatusLabel.AutoSize = true;
            chromeStatusLabel.Font = new Font("Segoe UI", 9.75F, FontStyle.Bold, GraphicsUnit.Point);
            chromeStatusLabel.Margin = new Padding(0, 2, 0, 2);
            statusLayout.Controls.Add(chromeStatusLabel, 0, 0);

            permissionLabel = new Label();
            permissionLabel.Name = "permissionStatus";
            permissionLabel.AutoSize = true;
            permissionLabel.Margin = new Padding(0, 2, 0, 2);
            statusLayout.Controls.Add(permissionLabel, 0, 1);

            rollbackLabel = new Label();
            rollbackLabel.Name = "rollbackStatus";
            rollbackLabel.AutoSize = true;
            rollbackLabel.ForeColor = MutedColor;
            rollbackLabel.Margin = new Padding(0, 2, 0, 0);
            statusLayout.Controls.Add(rollbackLabel, 0, 2);

            messageLabel = new Label();
            messageLabel.Name = "messageLabel";
            messageLabel.AutoSize = true;
            messageLabel.MinimumSize = new Size(0, 36);
            messageLabel.MaximumSize = new Size(640, 0);
            messageLabel.Padding = new Padding(9, 7, 9, 7);
            messageLabel.Margin = new Padding(0, 0, 0, 8);
            root.Controls.Add(messageLabel, 0, 3);

            profilesView = new ListView();
            profilesView.Name = "profilesView";
            profilesView.Dock = DockStyle.Fill;
            profilesView.View = View.Details;
            profilesView.FullRowSelect = true;
            profilesView.MultiSelect = false;
            profilesView.HideSelection = false;
            profilesView.HeaderStyle = ColumnHeaderStyle.Nonclickable;
            profilesView.MinimumSize = new Size(0, 120);
            profilesView.Margin = new Padding(0, 0, 0, 6);
            profilesView.Columns.Add("Профиль Chrome", 205);
            profilesView.Columns.Add("Авто-PiP для всех сайтов", 390);
            profilesView.Resize += delegate { FitProfilesColumns(); };
            root.Controls.Add(profilesView, 0, 4);

            backupsLink = new LinkLabel();
            backupsLink.Text = "Открыть папку резервных копий";
            backupsLink.AutoSize = true;
            backupsLink.Margin = new Padding(0, 0, 0, 8);
            backupsLink.LinkClicked += delegate { OpenBackupsFolder(); };
            root.Controls.Add(backupsLink, 0, 5);

            FlowLayoutPanel buttonsPanel = new FlowLayoutPanel();
            buttonsPanel.Dock = DockStyle.Fill;
            buttonsPanel.AutoSize = true;
            buttonsPanel.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            buttonsPanel.FlowDirection = FlowDirection.RightToLeft;
            buttonsPanel.WrapContents = false;
            buttonsPanel.Margin = new Padding(0);
            root.Controls.Add(buttonsPanel, 0, 6);

            closeButton = MakeButton("closeButton", "Закрыть");
            rollbackButton = MakeButton("rollbackButton", "Откатить");
            applyButton = MakeButton("applyButton", "Применить");
            applyButton.Font = new Font("Segoe UI", 9.75F, FontStyle.Bold, GraphicsUnit.Point);
            refreshButton = MakeButton("refreshButton", "Обновить");

            closeButton.Click += delegate { Close(); };
            rollbackButton.Click += delegate { RequestAction("rollback"); };
            applyButton.Click += delegate { RequestAction("apply"); };
            refreshButton.Click += delegate
            {
                pendingAction = null;
                RefreshStatus(true);
            };

            buttonsPanel.Controls.Add(closeButton);
            buttonsPanel.Controls.Add(rollbackButton);
            buttonsPanel.Controls.Add(applyButton);
            buttonsPanel.Controls.Add(refreshButton);
            CancelButton = closeButton;

            root.SizeChanged += delegate { UpdateWrapWidths(); };

            statusTimer = new Timer();
            statusTimer.Interval = 800;
            statusTimer.Tick += delegate { OnStatusTimerTick(); };

            Shown += delegate
            {
                UpdateWrapWidths();
                RefreshStatus(true);
                statusTimer.Start();
            };
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            try
            {
                statusTimer.Stop();
                statusTimer.Dispose();
            }
            catch { }
            base.OnFormClosed(e);
        }

        private static Button MakeButton(string name, string text)
        {
            Button button = new Button();
            button.Name = name;
            button.Text = text;
            button.AutoSize = true;
            button.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            button.MinimumSize = new Size(100, 32);
            button.Padding = new Padding(8, 3, 8, 3);
            button.Margin = new Padding(6, 0, 0, 0);
            button.UseVisualStyleBackColor = true;
            return button;
        }

        private void UpdateWrapWidths()
        {
            int width = Math.Max(300, root.ClientSize.Width - 8);
            if (width == wrapWidth) return;
            wrapWidth = width;
            introLabel.MaximumSize = new Size(width, 0);
            messageLabel.MaximumSize = new Size(width, 0);
        }

        private void FitProfilesColumns()
        {
            if (profilesView.Columns.Count < 2) return;
            int width = profilesView.ClientSize.Width - profilesView.Columns[0].Width
                - SystemInformation.VerticalScrollBarWidth - 8;
            if (width < 120) width = 120;
            profilesView.Columns[1].Width = width;
        }

        private void OpenBackupsFolder()
        {
            try
            {
                Directory.CreateDirectory(service.HelperDir);
                string backups = service.BackupDir;
                if (!Directory.Exists(backups)) Directory.CreateDirectory(backups);
                Process.Start(new ProcessStartInfo { FileName = backups, UseShellExecute = true });
            }
            catch (Exception ex)
            {
                SetMessage("Не удалось открыть папку: " + ex.Message, ErrorFore, ErrorBack);
            }
        }

        private void RefreshStatus(bool resetMessage)
        {
            SetupResult status;
            try
            {
                status = service.GetStatus("status");
            }
            catch (Exception ex)
            {
                lastChromeRunning = false;
                chromeStatusLabel.Text = "Chrome: не удалось проверить";
                chromeStatusLabel.ForeColor = ErrorFore;
                permissionLabel.Text = "Разрешение: ошибка чтения";
                permissionLabel.ForeColor = ErrorFore;
                rollbackLabel.Text = "Откат: неизвестно";
                rollbackButton.Enabled = false;
                profilesView.Items.Clear();
                if (resetMessage) SetMessage("Ошибка: " + ex.Message, ErrorFore, ErrorBack);
                return;
            }

            lastChromeRunning = status.chromeRunning;
            if (status.chromeRunning)
            {
                chromeStatusLabel.Text = "Chrome: запущен — полностью закройте все окна Chrome";
                chromeStatusLabel.ForeColor = WarnColor;
            }
            else if (status.chromeBackground)
            {
                chromeStatusLabel.Text = "Chrome: работает в фоне (без окон) — помощник закроет его сам";
                chromeStatusLabel.ForeColor = InfoFore;
            }
            else
            {
                chromeStatusLabel.Text = "Chrome: закрыт";
                chromeStatusLabel.ForeColor = OkColor;
            }

            profilesView.BeginUpdate();
            try
            {
                profilesView.Items.Clear();
                int total = status.profiles.Count;
                int enabledCount = 0;
                foreach (Dictionary<string, object> profile in status.profiles)
                {
                    string label = profile.ContainsKey("label") && profile["label"] != null
                        ? Convert.ToString(profile["label"], CultureInfo.CurrentCulture)
                        : "Chrome";
                    string stateText = profile.ContainsKey("status") && profile["status"] != null
                        ? Convert.ToString(profile["status"], CultureInfo.CurrentCulture)
                        : "неизвестно";
                    bool enabled = profile.ContainsKey("enabled") && profile["enabled"] is bool && (bool)profile["enabled"];
                    if (enabled) enabledCount += 1;
                    ListViewItem item = new ListViewItem(label);
                    item.SubItems.Add(stateText);
                    if (enabled)
                        item.SubItems[1].ForeColor = OkColor;
                    else
                        item.SubItems[1].ForeColor = WarnColor;
                    if (profile.ContainsKey("error") && profile["error"] is string && ((string)profile["error"]).Length > 0)
                        item.SubItems[1].ForeColor = ErrorFore;
                    profilesView.Items.Add(item);
                }
                FitProfilesColumns();

                if (total == 0)
                {
                    permissionLabel.Text = "Разрешение: профили Chrome не найдены";
                    permissionLabel.ForeColor = WarnColor;
                }
                else if (enabledCount == total)
                {
                    permissionLabel.Text = "Разрешение: включено для всех сайтов во всех профилях";
                    permissionLabel.ForeColor = OkColor;
                }
                else if (enabledCount > 0)
                {
                    permissionLabel.Text = "Разрешение: включено не во всех профилях (" + enabledCount.ToString(CultureInfo.InvariantCulture)
                        + " из " + total.ToString(CultureInfo.InvariantCulture) + ") — нажмите «Применить»";
                    permissionLabel.ForeColor = WarnColor;
                }
                else
                {
                    permissionLabel.Text = "Разрешение: не включено — нажмите «Применить»";
                    permissionLabel.ForeColor = WarnColor;
                }

                rollbackLabel.Text = status.rollbackAvailable
                    ? "Откат: доступен — вернёт разрешения как было до помощника"
                    : "Откат: пока нечего откатывать";
                rollbackButton.Enabled = status.rollbackAvailable;
            }
            finally
            {
                profilesView.EndUpdate();
            }

            if (!resetMessage || pendingAction != null) return;

            if (status.errors.Count > 0 && status.profiles.Count > 0)
            {
                SetMessage("Не удалось прочитать данные: " + status.errors[0], ErrorFore, ErrorBack);
            }
            else if (status.profiles.Count == 0)
            {
                SetMessage(
                    "Профили Chrome не найдены. Запустите Chrome хотя бы один раз, закройте его и нажмите «Обновить».",
                    ErrorFore,
                    ErrorBack);
            }
            else
            {
                bool allEnabled = true;
                foreach (Dictionary<string, object> profile in status.profiles)
                {
                    bool enabled = profile.ContainsKey("enabled") && profile["enabled"] is bool && (bool)profile["enabled"];
                    if (!enabled) { allEnabled = false; break; }
                }
                if (allEnabled)
                {
                    SetMessage("Авто-PiP уже разрешён для всех сайтов. Можно открывать Chrome и смотреть видео.", SuccessFore, SuccessBack);
                }
                else if (status.chromeRunning)
                {
                    SetMessage("Полностью закройте Chrome и нажмите «Применить» — помощник включит авто-PiP для всех сайтов.", InfoFore, InfoBack);
                }
                else if (status.chromeBackground)
                {
                    SetMessage("Chrome работает в фоне (без окон). Нажмите «Применить» — помощник сам закроет фоновый Chrome и включит авто-PiP для всех сайтов.", InfoFore, InfoBack);
                }
                else
                {
                    SetMessage("Chrome закрыт. Нажмите «Применить», чтобы включить авто-PiP для всех сайтов.", InfoFore, InfoBack);
                }
            }
        }

        private void RequestAction(string action)
        {
            pendingAction = null;
            ExecuteAction(action);
        }

        private void ExecuteAction(string action)
        {
            SetupResult result;
            Cursor = Cursors.WaitCursor;
            try
            {
                result = action == "apply" ? service.Apply() : service.Rollback();
            }
            catch (Exception ex)
            {
                result = new SetupResult();
                result.command = action;
                result.ok = false;
                result.errorCode = HelperService.CodeError;
                result.message = "Ошибка: " + ex.Message;
            }
            finally
            {
                Cursor = Cursors.Default;
            }

            if (!result.ok && result.errorCode == HelperService.CodeChromeRunning)
            {
                pendingAction = action;
                RefreshStatus(false);
                string tail = action == "apply"
                    ? "настройка применится автоматически, как только он закроется."
                    : "откат выполнится автоматически, как только он закроется.";
                SetMessage("Chrome ещё открыт. Полностью закройте все окна Chrome — " + tail, InfoFore, InfoBack);
                return;
            }

            pendingAction = null;
            RefreshStatus(false);

            if (result.ok)
            {
                if (action == "apply")
                {
                    if (result.changed > 0)
                    {
                        SetMessage(
                            "Готово! Разрешение включено. Откройте Chrome и смотрите видео — при переходе на другую вкладку оно само откроется в окне PiP.",
                            SuccessFore,
                            SuccessBack);
                    }
                    else
                    {
                        SetMessage("Уже включено — можно открывать Chrome и смотреть видео.", SuccessFore, SuccessBack);
                    }
                }
                else
                {
                    SetMessage(
                        "Готово! Настройка откачена — Chrome снова работает с разрешениями как раньше.",
                        SuccessFore,
                        SuccessBack);
                }
            }
            else if (result.errorCode == HelperService.CodeNothingToRollback)
            {
                SetMessage(result.message, InfoFore, InfoBack);
            }
            else
            {
                SetMessage(result.message, ErrorFore, ErrorBack);
            }
        }

        private void OnStatusTimerTick()
        {
            bool running = service.IsChromeRunning();
            if (running != lastChromeRunning)
                RefreshStatus(false);
            if (!running && pendingAction != null)
            {
                string action = pendingAction;
                pendingAction = null;
                ExecuteAction(action);
            }
        }

        private void SetMessage(string text, Color fore, Color back)
        {
            messageLabel.Text = text;
            messageLabel.ForeColor = fore;
            messageLabel.BackColor = back;
            messageLabel.Visible = !string.IsNullOrEmpty(text);
        }
    }
}
