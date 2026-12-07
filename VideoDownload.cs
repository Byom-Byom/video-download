using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Net;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

static class VideoDownload
{
    const string Title = "영상 다운로드";
    const string HostName = "com.byombyom.video_download";
    const string HostKey = @"Software\Google\Chrome\NativeMessagingHosts\" + HostName;

    // yt-dlp와 ffmpeg를 두는 폴더. engine.txt에 다른 경로를 적으면 그곳을 쓴다
    static readonly string EngineFile = Path.Combine(Application.StartupPath, "engine.txt");
    static readonly string Engine = File.Exists(EngineFile) ? File.ReadAllText(EngineFile).Trim() : Path.Combine(Application.StartupPath, "engine");
    static readonly string YtDlp = Path.Combine(Engine, "yt-dlp.exe");
    static readonly string Ffmpeg = Path.Combine(Engine, "ffmpeg");

    static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue }; // 영상 정보가 기본 한도를 넘기도 한다
    static readonly Stream Output = Console.OpenStandardOutput();
    static readonly object Gate = new object();
    static Process running;
    static bool canceled, updating;

    [STAThread]
    static void Main(string[] args)
    {
        // 크롬은 부른 확장의 주소를 첫 인자로 넘긴다. 없으면 사용자가 더블클릭한 것
        if (args.Length > 0 && args[0].StartsWith("chrome-extension://")) Serve();
        else Register();
    }

    static void Register()
    {
        string manifest = Path.Combine(Application.StartupPath, HostName + ".json");
        if (!File.Exists(manifest))
        {
            MessageBox.Show("압축을 모두 해제한 다음 폴더 안의 VideoDownload.exe를 실행해 주세요.", Title);
            return;
        }
        bool installed = File.Exists(YtDlp) && Directory.Exists(Ffmpeg);
        if (!installed && !Install()) return;

        bool connected;
        using (RegistryKey key = Registry.CurrentUser.CreateSubKey(HostKey))
        {
            connected = (key.GetValue("") as string) == manifest;
            key.SetValue("", manifest);
        }
        if (!installed || !connected)
            MessageBox.Show("크롬에 연결했습니다. 이제 크롬에서 확장 프로그램을 사용할 수 있습니다.", Title);
        else if (MessageBox.Show("이미 크롬에 연결되어 있습니다. 연결을 해제할까요?", Title, MessageBoxButtons.YesNo, MessageBoxIcon.None, MessageBoxDefaultButton.Button2) == DialogResult.Yes)
            Registry.CurrentUser.DeleteSubKey(HostKey, false);
    }

    // yt-dlp와 ffmpeg를 공식 배포처에서 내려받는다

    static bool Install()
    {
        bool done = false;
        using (Form form = new Form { Text = Title, ClientSize = new Size(380, 84), FormBorderStyle = FormBorderStyle.FixedDialog, MaximizeBox = false, MinimizeBox = false, StartPosition = FormStartPosition.CenterScreen, Font = SystemFonts.MessageBoxFont })
        {
            Label label = new Label { Left = 16, Top = 16, Width = 348, Height = 20 };
            ProgressBar bar = new ProgressBar { Left = 16, Top = 44, Width = 348, Height = 20 };
            form.Controls.AddRange(new Control[] { label, bar });
            form.Shown += async (s, e) =>
            {
                try
                {
                    ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
                    using (WorkFolder work = new WorkFolder())
                    {
                        if (!Directory.Exists(Ffmpeg))
                        {
                            label.Text = "ffmpeg를 다운로드하고 있습니다. (약 90MB)";
                            string zip = await Fetch("https://github.com/yt-dlp/FFmpeg-Builds/releases/download/latest/", "ffmpeg-master-latest-win64-gpl-shared.zip", "checksums.sha256", work.Dir, bar);
                            string unpacked = Path.Combine(work.Dir, "ffmpeg");
                            await Task.Run(() => Unpack(zip, unpacked));
                            Directory.Move(unpacked, Ffmpeg);
                        }
                        if (!File.Exists(YtDlp))
                        {
                            label.Text = "yt-dlp를 다운로드하고 있습니다. (약 23MB)";
                            File.Move(await Fetch("https://github.com/yt-dlp/yt-dlp/releases/latest/download/", "yt-dlp.exe", "SHA2-256SUMS", work.Dir, bar), YtDlp);
                        }
                    }
                    done = true;
                }
                catch (Exception error)
                {
                    if (!form.IsDisposed) MessageBox.Show(form, (error is UnauthorizedAccessException
                        ? "이 폴더에는 파일을 저장할 수 없습니다. 「문서」와 같은 다른 폴더로 이동하고 다시 실행해 주세요."
                        : "설치하지 못했습니다. 인터넷 연결을 확인하고 다시 실행해 주세요.") + "\n\n" + error.Message, Title);
                }
                form.Close();
            };
            form.ShowDialog();
        }
        return done;
    }

    static async Task<string> Fetch(string from, string name, string sums, string folder, ProgressBar bar)
    {
        string file = Path.Combine(folder, name);
        using (WebClient client = new WebClient())
        {
            string expected = (await client.DownloadStringTaskAsync(from + sums)).Split('\n').Select(line => line.Split(new[] { ' ', '*', '\r' }, StringSplitOptions.RemoveEmptyEntries))
                .First(parts => parts.Length == 2 && parts[1] == name)[0];
            client.DownloadProgressChanged += (s, e) => bar.Value = e.ProgressPercentage;
            await client.DownloadFileTaskAsync(from + name, file);
            string actual = await Task.Run(() => { using (SHA256 sha = SHA256.Create()) using (Stream stream = File.OpenRead(file)) return BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", ""); });
            if (!actual.Equals(expected, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException(name + " 파일이 손상되었습니다.");
        }
        return file;
    }

    static void Unpack(string zip, string folder)
    {
        Directory.CreateDirectory(folder);
        using (ZipArchive archive = ZipFile.OpenRead(zip))
            foreach (ZipArchiveEntry entry in archive.Entries.Where(e => e.Name != "" && e.Name != "ffplay.exe" && (e.FullName.Contains("/bin/") || e.Name == "LICENSE.txt")))
                entry.ExtractToFile(Path.Combine(folder, entry.Name));
    }

    // 크롬과 주고받기: 길이 4바이트 + UTF-8 JSON

    static void Serve()
    {
        Stream input = Console.OpenStandardInput();
        Dictionary<string, object> job = Receive(input);
        if (job == null) return;
        new Thread(() =>
        {
            while (Receive(input) != null) { }
            Cancel();
        }) { IsBackground = true }.Start();

        try
        {
            switch (Text(job, "cmd"))
            {
                case "download": Download(job); break;
                case "sizes": Sizes(job); break;
                case "subtitles": Subtitles(job); break;
                case "update": Update(); break;
                case "open": Open(job); break;
                case "choose": Send("done", ChooseFolder()); break;
                case "version": Send("done", FileVersionInfo.GetVersionInfo(YtDlp).FileVersion); break;
            }
        }
        catch (Exception e) { Send("error", e.Message); }
    }

    static Dictionary<string, object> Receive(Stream input)
    {
        byte[] size = ReadBytes(input, 4);
        byte[] body = size == null ? null : ReadBytes(input, BitConverter.ToInt32(size, 0));
        return body == null ? null : Json.Deserialize<Dictionary<string, object>>(Encoding.UTF8.GetString(body));
    }

    static byte[] ReadBytes(Stream input, int count)
    {
        byte[] buffer = new byte[count];
        for (int done = 0; done < count; )
        {
            int got = input.Read(buffer, done, count - done);
            if (got <= 0) return null;
            done += got;
        }
        return buffer;
    }

    static void Send(string type, string value)
    {
        byte[] body = Encoding.UTF8.GetBytes(Json.Serialize(new { type, value }));
        lock (Gate)
        {
            if (canceled) return;
            try
            {
                Output.Write(BitConverter.GetBytes(body.Length), 0, 4);
                Output.Write(body, 0, body.Length);
                Output.Flush();
            }
            catch (IOException) { } // 크롬이 먼저 닫혔다. 곧 Cancel이 불린다
        }
    }

    static string Text(Dictionary<string, object> job, string name)
    {
        object value;
        return job.TryGetValue(name, out value) ? value as string : null;
    }

    static bool Flag(Dictionary<string, object> job, string name)
    {
        object value;
        return job.TryGetValue(name, out value) && Equals(value, true);
    }

    // 저장 폴더. {374DE290…}는 윈도우 「다운로드」 폴더를 가리키는 값

    static string Folder(Dictionary<string, object> job)
    {
        string folder = Text(job, "folder")
            ?? Registry.GetValue(@"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders", "{374DE290-123F-4565-9164-39C4925E467B}", null) as string
            ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Downloads");
        Directory.CreateDirectory(folder);
        return folder;
    }

    static void Open(Dictionary<string, object> job)
    {
        string file = Text(job, "file");
        string target = file != null && File.Exists(file) ? file : Folder(job);
        bool play = Flag(job, "play") && Regex.IsMatch(target, @"\.(mp4|webm|mkv|mov|m4a|txt)$", RegexOptions.IgnoreCase);
        Process.Start("explorer.exe", (target == file && !play ? "/select," : "") + "\"" + target + "\"");
        Send("done", "");
    }

    static string ChooseFolder()
    {
        // 크롬이 켠 프로그램의 창은 크롬 뒤에 깔려, 맨 앞에 두는 투명한 창을 주인으로 삼는다
        using (Form owner = new Form { TopMost = true, ShowInTaskbar = false, Opacity = 0, StartPosition = FormStartPosition.CenterScreen })
        {
            owner.Show();
            owner.Activate();
            IFileOpenDialog dialog = (IFileOpenDialog)new FileOpenDialog();
            dialog.SetOptions(0x20 | 0x40); // FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM
            dialog.SetTitle("영상을 저장할 폴더");
            if (dialog.Show(owner.Handle) != 0) return null;
            IShellItem item;
            string path;
            dialog.GetResult(out item);
            item.GetDisplayName(0x80058000, out path); // SIGDN_FILESYSPATH
            return path;
        }
    }

    // .NET의 폴더 고르기 창은 주소를 붙여 넣을 수 없는 옛 모양이라 윈도우 것을 부른다. 안 쓰는 함수도 순서 때문에 있어야 한다
    [ComImport, Guid("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7")]
    class FileOpenDialog { }

    [ComImport, Guid("42F85136-DB7E-439C-85F1-E4075D135FC8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IFileOpenDialog
    {
        [PreserveSig] int Show(IntPtr owner);
        void SetFileTypes(); void SetFileTypeIndex(); void GetFileTypeIndex(); void Advise(); void Unadvise();
        void SetOptions(uint options);
        void GetOptions(); void SetDefaultFolder(); void SetFolder(); void GetFolder(); void GetCurrentSelection(); void SetFileName(); void GetFileName();
        void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
        void SetOkButtonLabel(); void SetFileNameLabel();
        void GetResult(out IShellItem item);
    }

    [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IShellItem
    {
        void BindToHandler(); void GetParent();
        void GetDisplayName(uint form, [MarshalAs(UnmanagedType.LPWStr)] out string name);
    }

    // 용량 확인과 다운로드가 같은 것을 골라야 한다
    static List<string> Choice(bool all, string format)
    {
        List<string> args = new List<string> {
            "--encoding", "utf-8", "--no-playlist",
            "--playlist-items", all ? "1:20" : "1",
            "--cache-dir", Path.Combine(Engine, "cache"),
            "--ffmpeg-location", Ffmpeg,
            "--js-runtimes", "node",
        };
        if (format == "audio") args.AddRange(new[] { "-f", "ba[ext=m4a]/ba/b", "-x", "--audio-format", "m4a" });
        else args.AddRange(new[] {
            "-S", (format == "best" ? "" : "res:" + int.Parse(format) + ",") + "lang,quality,res,fps,vcodec:h264,acodec:aac",
            "--merge-output-format", "mp4",
            "--remux-video", "webm>webm/mkv>mkv/mov>mov/mp4",
        });
        return args;
    }

    static void Sizes(Dictionary<string, object> job)
    {
        const string fields = "{filesize,filesize_approx,protocol,url,duration,live_status,title}";
        List<string> args = Choice(Flag(job, "all"), Text(job, "format"));
        args.AddRange(new[] { "--print", "@S {\"page\":%(original_url,webpage_url)j,\"one\":%(." + fields + ")j,\"parts\":%(requested_formats.:." + fields + "|null)j}", "--" });
        args.AddRange(((System.Collections.IEnumerable)job["urls"]).Cast<string>().Select(WebAddress));
        using (WorkFolder work = new WorkFolder())
            Run(work.Dir, args, line => { if (line.StartsWith("@S ")) Send("size", line.Substring(3)); });
        Send("done", "");
    }

    static void Download(Dictionary<string, object> job)
    {
        string url = WebAddress(Text(job, "url"));
        string title = Text(job, "title");
        string cookies = Text(job, "cookies");
        string format = Text(job, "format");
        string folder = Folder(job);
        string name = Text(job, "name");
        bool all = Flag(job, "all");

        using (WorkFolder work = new WorkFolder())
        {
            List<string> args = Choice(all, format);
            args.AddRange(new[] {
                "--newline", "--progress", "--abort-on-unavailable-fragments",
                "-P", folder, "-P", "temp:" + work.Dir,
                "--progress-template", "download:@P %(progress._percent_str)s",
                // j(JSON)로 받아야 페이지가 제목에 줄바꿈을 넣어 @F 줄을 꾸며 내지 못한다
                "--print", "before_dl:@T %(title)j",
                "--print", "before_dl:@L %(duration|0)d",
                "--print", "after_move:@F %(filepath)j",
                "-o", (name != null ? Unused(job, folder, name, all ? "*" : ".*").Replace("%", "%%")
                        : (title != null ? FileName(title).Replace("%", "%%") : "%(title).80s") + Stamp(job))
                    + (all ? "%(playlist_index& {}|)s" : "") + (name == null ? "%(height& {}p|)s" : "") + ".%(ext)s",
            });
            if (Text(job, "referer") != null) args.AddRange(new[] { "--add-headers", "Referer:" + WebAddress(Text(job, "referer")) });
            if (Text(job, "agent") != null) args.AddRange(new[] { "--user-agent", Text(job, "agent") });
            if (cookies != null)
            {
                string file = Path.Combine(work.Dir, "cookies.txt");
                File.WriteAllText(file, cookies, new UTF8Encoding(false));
                args.AddRange(new[] { "--cookies", file });
            }
            args.AddRange(new[] { "--", url });

            string saved = null, error = null, percent = null;
            Run(work.Dir, args, line =>
            {
                if (line.StartsWith("@T ")) Send("title", name ?? title ?? Json.Deserialize<string>(line.Substring(3)));
                else if (line.StartsWith("@L ")) Send("seconds", line.Substring(3));
                else if (line.StartsWith("@F ")) saved = Json.Deserialize<string>(line.Substring(3));
                else if (line.StartsWith("@P "))
                {
                    string now = line.Substring(3).Trim().Split('.')[0];
                    if (now != percent) Send("percent", percent = now);
                }
                // 사진과 영상이 섞인 글은 사진마다 이 오류를 낸다
                else if (line.StartsWith("ERROR:") && !line.Contains("No video formats found")) error = line.Substring(6).Trim();
            });
            if (saved != null && error == null) Send("done", saved);
            else Send("error", error ?? "No video");
        }
    }

    static void Subtitles(Dictionary<string, object> job)
    {
        string url = WebAddress(Text(job, "url"));
        string folder = Folder(job);
        using (WorkFolder work = new WorkFolder())
        {
            string stem = Path.Combine(work.Dir, "video"), error = null;
            Action<string> onLine = line => { if (line.StartsWith("ERROR:")) error = line.Substring(6).Trim(); };

            List<string> args = Choice(false, "best");
            args.AddRange(new[] { "--skip-download", "--write-info-json", "-o", stem, "--", url });
            Run(work.Dir, args, onLine);
            if (error != null) { Send("error", error); return; }

            Dictionary<string, object> info = Json.Deserialize<Dictionary<string, object>>(File.ReadAllText(stem + ".info.json"));
            string language = Text(info, "language") ?? "";
            string[] written = Keys(info, "subtitles"), automatic = Keys(info, "automatic_captions");
            // AI 더빙이 붙은 영상은 더빙한 언어도 -orig로 들어 있어 원래 언어부터 찾는다
            string chosen = written.FirstOrDefault(k => k.StartsWith("ko"))
                ?? written.FirstOrDefault(k => language != "" && k.StartsWith(language.Split('-')[0]))
                ?? automatic.FirstOrDefault(k => k == language + "-orig")
                ?? automatic.FirstOrDefault(k => k.EndsWith("-orig"))
                ?? written.FirstOrDefault()
                ?? automatic.FirstOrDefault(k => k == language);
            if (chosen == null) { Send("error", "No subtitles"); return; }

            args = Choice(false, "best");
            args.AddRange(new[] { "--skip-download", "--load-info-json", stem + ".info.json", written.Contains(chosen) ? "--write-subs" : "--write-auto-subs",
                "--sub-langs", Regex.Escape(chosen), "--sub-format", "json3", "-o", stem });
            Run(work.Dir, args, onLine);
            string file = Directory.GetFiles(work.Dir, "*.json3").FirstOrDefault();
            if (file == null) { Send("error", error ?? "No subtitles"); return; }

            string name = Text(job, "name");
            string saved = Path.Combine(folder, (name != null ? Unused(job, folder, name, " 스크립트.*") : FileName(Text(info, "title") ?? "") + Stamp(job)) + " 스크립트.txt");
            File.WriteAllText(saved, Script(File.ReadAllText(file)), Encoding.UTF8);
            Send("done", saved);
        }
    }

    static string[] Keys(Dictionary<string, object> info, string name)
    {
        object value;
        Dictionary<string, object> found = info.TryGetValue(name, out value) ? value as Dictionary<string, object> : null;
        return found == null ? new string[0] : found.Keys.Where(k => k != "live_chat").ToArray();
    }

    // 짧게 끊긴 자막을 이어 붙이고, 백 자가 넘은 뒤 첫 문장 끝에서 문단을 나눈다
    static string Script(string json3)
    {
        var captions = ((System.Collections.IEnumerable)Json.Deserialize<Dictionary<string, object>>(json3)["events"]).Cast<Dictionary<string, object>>()
            .Where(caption => caption.ContainsKey("segs"))
            .Select(caption => string.Concat(((System.Collections.IEnumerable)caption["segs"]).Cast<Dictionary<string, object>>().Select(piece => Text(piece, "utf8"))));
        string text = Regex.Replace(string.Join(" ", captions), @"\s+", " ").Trim();
        return Regex.Replace(text, @"(.{100,300}?[.?!]|.{300}\S*)\s", "$1\r\n\r\n") + "\r\n";
    }

    static void Update()
    {
        updating = true;
        using (WorkFolder work = new WorkFolder())
        {
            int code = Run(work.Dir, new List<string> { "-U" }, line => { });
            Send(code == 0 ? "done" : "error", "");
        }
    }

    static string WebAddress(string text)
    {
        Uri uri;
        if (!Uri.TryCreate(text, UriKind.Absolute, out uri) || (uri.Scheme != "http" && uri.Scheme != "https"))
            throw new ArgumentException("Unsupported URL");
        return text;
    }

    static DateTime Started(Dictionary<string, object> job)
    {
        return DateTimeOffset.FromUnixTimeMilliseconds(Convert.ToInt64(job["started"])).LocalDateTime;
    }

    // 시각이 없으면 제목이 같은 다른 영상을 이미 받은 것으로 보고 건너뛴다. 다시 시도할 때는 시각이 같아야 받은 영상을 또 받지 않는다
    static string Stamp(Dictionary<string, object> job) { return Started(job).ToString(" [yyMMdd-HHmmss]"); }

    // 사용자가 지은 이름에는 시각을 안 붙이는 대신, 이 일을 시작하기 전부터 있던 파일과 겹치면 번호를 붙인다
    static string Unused(Dictionary<string, object> job, string folder, string name, string rest)
    {
        name = FileName(name);
        string free = name;
        for (int n = 2; Directory.GetFiles(folder, free + rest).Any(file => File.GetCreationTime(file) < Started(job)); n++) free = name + " (" + n + ")";
        return free;
    }

    static string FileName(string title)
    {
        string name = string.Concat(title.Select(c => c == '$' ? '＄' : Path.GetInvalidFileNameChars().Contains(c) ? ' ' : c)); // yt-dlp가 $이름을 환경 변수로 바꾼다
        name = Regex.Replace(name, @"\s+", " ").Trim().TrimStart('~', ' '); // yt-dlp가 맨 앞 ~를 사용자 폴더로 바꾼다
        if (name.Length > 80) name = name.Substring(0, char.IsHighSurrogate(name[79]) ? 79 : 80).Trim();
        return name == "" ? "영상" : name;
    }

    // yt-dlp 실행

    static int Run(string temp, List<string> args, Action<string> onLine)
    {
        if (!File.Exists(YtDlp)) throw new FileNotFoundException("VideoDownload.exe를 실행하여 설치를 완료해 주세요.");
        ProcessStartInfo info = new ProcessStartInfo(YtDlp, "--ignore-config " + string.Join(" ", args.Select(Quote)))
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
        };
        // yt-dlp.exe는 켜질 때마다 임시 폴더에 자신을 풀고, 강제로 끄면 그대로 남긴다
        info.EnvironmentVariables["TEMP"] = info.EnvironmentVariables["TMP"] = temp;
        // 크롬을 켠 뒤에 설치한 Node.js는 크롬이 물려준 PATH에 없다
        info.EnvironmentVariables["PATH"] += ";" + Environment.GetEnvironmentVariable("PATH", EnvironmentVariableTarget.Machine) + ";" + Environment.GetEnvironmentVariable("PATH", EnvironmentVariableTarget.User);

        using (Process process = new Process { StartInfo = info })
        {
            // 오류 글에는 사이트가 보낸 말이 섞이므로 신호(@)는 표준 출력에서만 받는다
            process.OutputDataReceived += (s, e) => { if (e.Data != null && e.Data.StartsWith("@")) lock (process) onLine(e.Data); };
            process.ErrorDataReceived += (s, e) => { if (e.Data != null && e.Data.StartsWith("ERROR:")) lock (process) onLine(e.Data); };
            lock (Gate)
            {
                if (canceled) return -1;
                process.Start();
                running = process;
            }
            process.StandardInput.Close();
            process.BeginOutputReadLine();
            process.BeginErrorReadLine();
            process.WaitForExit();
            lock (Gate) running = null;
            return process.ExitCode;
        }
    }

    static void Cancel()
    {
        lock (Gate)
        {
            canceled = true;
            // 자기 파일을 바꾸는 중에 끄면 yt-dlp.exe가 깨진다
            if (running == null || updating) return;
            Process.Start(new ProcessStartInfo("taskkill.exe", "/T /F /PID " + running.Id) { UseShellExecute = false, CreateNoWindow = true }).WaitForExit();
        }
    }

    // 윈도우 프로그램이 인자를 나누는 규칙(CommandLineToArgvW)에 맞춘 따옴표
    static string Quote(string arg)
    {
        StringBuilder quoted = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in arg)
        {
            if (c == '\\') { slashes++; continue; }
            quoted.Append('\\', c == '"' ? slashes * 2 + 1 : slashes).Append(c);
            slashes = 0;
        }
        return quoted.Append('\\', slashes * 2).Append('"').ToString();
    }

    // 받는 중인 조각과 로그인 쿠키를 두는 폴더. 이름이 프로세스 번호라 갑자기 꺼져 남은 것을 다음 실행이 알아보고 지운다
    sealed class WorkFolder : IDisposable
    {
        public readonly string Dir;

        public WorkFolder()
        {
            string root = Path.Combine(Engine, "tmp");
            Directory.CreateDirectory(root);
            HashSet<string> alive = new HashSet<string>(Process.GetProcessesByName("VideoDownload").Select(p => p.Id.ToString()));
            string mine = Process.GetCurrentProcess().Id.ToString();
            foreach (string old in Directory.GetDirectories(root).Where(d => Regex.IsMatch(Path.GetFileName(d), @"^\d+$")))
                if (Path.GetFileName(old) == mine || !alive.Contains(Path.GetFileName(old))) Delete(old);
            Dir = Path.Combine(root, mine);
            Directory.CreateDirectory(Dir);
        }

        public void Dispose() { Delete(Dir); }

        // 강제로 끈 프로그램이 파일을 놓기까지 잠깐 걸린다
        static void Delete(string dir)
        {
            for (int i = 0; i < 10; i++)
            {
                try { Directory.Delete(dir, true); return; }
                catch (IOException) { Thread.Sleep(100); }
                catch (UnauthorizedAccessException) { Thread.Sleep(100); }
            }
        }
    }
}
