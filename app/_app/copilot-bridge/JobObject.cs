using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace CopilotBridge {
    public sealed class JobObject : IDisposable {
        [StructLayout(LayoutKind.Sequential)]
        struct Limits {
            public long ProcessTime, JobTime;
            public uint Flags;
            public UIntPtr Minimum, Maximum;
            public uint Active;
            public UIntPtr Affinity;
            public uint Priority, Scheduling;
            public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
            public UIntPtr ProcessMemory, JobMemory, PeakProcess, PeakJob;
        }
        // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION: 48 bytes in both 32-bit and 64-bit processes.
        [StructLayout(LayoutKind.Sequential)]
        struct Accounting {
            public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
            public uint PageFaults, Total, Active, Terminated;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct Startup {
            public int Size;
            public IntPtr Reserved, Desktop, Title;
            public int X,Y,W,H,Columns,Rows,Fill,Flags;
            public short Show, ReservedSize;
            public IntPtr ReservedBytes, Input, Output, Error;
        }
        struct Child { public IntPtr Process, Thread; public int Id, ThreadId; }
        [DllImport("kernel32",SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr attributes,string name);
        [DllImport("kernel32",SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job,int kind,ref Limits info,int size);
        [DllImport("kernel32",SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job,int kind,out Accounting info,int size,IntPtr returned);
        [DllImport("kernel32",SetLastError=true)] static extern bool TerminateJobObject(IntPtr job,uint exitCode);
        [DllImport("kernel32",SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job,IntPtr process);
        [DllImport("kernel32",SetLastError=true,CharSet=CharSet.Unicode)]
        static extern bool CreateProcess(string file,StringBuilder args,IntPtr pa,IntPtr ta,bool inherit,int flags,
            IntPtr env,string cwd,ref Startup start,out Child child);
        [DllImport("kernel32",SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
        [DllImport("kernel32")] static extern bool TerminateProcess(IntPtr process,int exitCode);
        [DllImport("kernel32")] static extern bool CloseHandle(IntPtr handle);
        delegate bool WindowCallback(IntPtr window,IntPtr data);
        [DllImport("kernel32",SetLastError=true)] static extern bool IsProcessInJob(IntPtr process,IntPtr job,out bool member);
        [DllImport("user32")] static extern bool EnumWindows(WindowCallback callback,IntPtr data);
        [DllImport("user32")] static extern uint GetWindowThreadProcessId(IntPtr window,out uint processId);
        [DllImport("user32")] static extern bool IsWindowVisible(IntPtr window);
        [DllImport("user32")] static extern bool IsIconic(IntPtr window);
        [DllImport("user32")] static extern bool IsHungAppWindow(IntPtr window);
        [DllImport("user32")] static extern IntPtr GetWindow(IntPtr window,uint relation);
        [DllImport("user32")] static extern IntPtr MonitorFromWindow(IntPtr window,uint fallback);
        [DllImport("user32",EntryPoint="GetWindowLongW")] static extern int GetWindowLong(IntPtr window,int index);
        [DllImport("user32",EntryPoint="SetWindowLongW")] static extern int SetWindowLong(IntPtr window,int index,int value);
        [DllImport("user32",EntryPoint="SetWindowLongPtrW")] static extern IntPtr SetWindowLongPtr(IntPtr window,int index,IntPtr value);
        [DllImport("user32")] static extern bool IsWindow(IntPtr window);
        [DllImport("user32")] static extern IntPtr GetDesktopWindow();
        [DllImport("user32",EntryPoint="GetClassNameW",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr window,StringBuilder name,int size);
        [DllImport("user32")] static extern bool SetWindowPos(IntPtr window,IntPtr after,int x,int y,int w,int h,uint flags);
        [DllImport("user32")] static extern bool ShowWindow(IntPtr window,int command);
        delegate void EventCallback(IntPtr hook,uint kind,IntPtr window,int item,int child,uint thread,uint time);
        [StructLayout(LayoutKind.Sequential)]
        struct Message { public IntPtr Window; public uint Kind; public IntPtr W, L; public uint Time; public int X, Y, Extra; }
        [DllImport("user32")] static extern IntPtr GetAncestor(IntPtr window,uint relation);
        [DllImport("user32")] static extern IntPtr SetWinEventHook(uint first,uint last,IntPtr module,EventCallback callback,int processId,uint threadId,uint flags);
        [DllImport("user32")] static extern bool UnhookWinEvent(IntPtr hook);
        [DllImport("user32",EntryPoint="GetMessageW")] static extern int GetMessage(out Message message,IntPtr window,uint first,uint last);
        [DllImport("user32",EntryPoint="PeekMessageW")] static extern bool PeekMessage(out Message message,IntPtr window,uint first,uint last,uint remove);
        [DllImport("user32",EntryPoint="PostThreadMessageW")] static extern bool PostThreadMessage(uint thread,uint kind,IntPtr w,IntPtr l);
        [DllImport("kernel32")] static extern uint GetCurrentThreadId();
        [DllImport("user32")] static extern IntPtr GetForegroundWindow();
        [DllImport("user32")] static extern bool SetForegroundWindow(IntPtr window);
        [DllImport("user32")] static extern bool AttachThreadInput(uint from,uint to,bool attach);
        [DllImport("user32")] static extern UIntPtr SetTimer(IntPtr window,UIntPtr id,uint interval,IntPtr callback);
        [DllImport("user32")] static extern bool KillTimer(IntPtr window,UIntPtr id);
        readonly Dictionary<IntPtr,int> hidden = new Dictionary<IntPtr,int>();
        Thread guard;
        uint guardId;
        IntPtr previous;
        UIntPtr retry;
        int tries;
        readonly Dictionary<string,IntPtr> anchors = new Dictionary<string,IntPtr>();
        IntPtr handle;

        public JobObject() {
            handle = CreateJobObject(IntPtr.Zero,null);
            var limits = new Limits { Flags=0x2000 };
            if (handle==IntPtr.Zero || !SetInformationJobObject(handle,9,ref limits,Marshal.SizeOf(limits))) {
                var error = new Win32Exception();
                Dispose();
                throw error;
            }
        }

        public Process Start(string file,string arguments) {
            var startup = new Startup { Flags=1, Show=0 };
            startup.Size = Marshal.SizeOf(startup);
            Child child;
            // Suspended until assigned so browser descendants inherit the job.
            if (!CreateProcess(file,new StringBuilder("\""+file+"\" "+arguments),IntPtr.Zero,IntPtr.Zero,
                false,0x08000004,IntPtr.Zero,null,ref startup,out child)) throw new Win32Exception();
            try {
                if (!AssignProcessToJobObject(handle,child.Process)) throw new Win32Exception();
                var process = Process.GetProcessById(child.Id);
                StartGuard(child.Id);
                if (process.Handle==IntPtr.Zero || ResumeThread(child.Thread)==uint.MaxValue) throw new Win32Exception();
                return process;
            } catch {
                TerminateProcess(child.Process,1);
                throw;
            } finally {
                CloseHandle(child.Thread);
                CloseHandle(child.Process);
            }
        }

        // True only when every process in the job, not just the one we started, is confirmed gone. Zero checks once.
        public bool WaitForExit(int timeoutMs) {
            // A null job handle would query the job this process itself runs in.
            if (handle==IntPtr.Zero) return true;
            var timer = Stopwatch.StartNew();
            while (true) {
                Accounting info;
                if (QueryInformationJobObject(handle,1,out info,Marshal.SizeOf(typeof(Accounting)),IntPtr.Zero) && info.Active==0) return true;
                var left = timeoutMs-timer.ElapsedMilliseconds;
                if (left<=0) return false;
                Thread.Sleep((int)Math.Min(25,left));
            }
        }

        // Closing the job also ends its processes, but returns before they are gone. The job stays usable afterwards.
        public bool Terminate(int timeoutMs) {
            if (handle==IntPtr.Zero) return true;
            // A failed request shows up as a job that never empties.
            TerminateJobObject(handle,1);
            return WaitForExit(timeoutMs);
        }

        // The start window stays hidden, so it can own later windows of its kind. Owned windows never get a taskbar button,
        // and unlike a style change the owner takes effect without waiting for the browser, before the window is shown.
        void StartGuard(int processId) {
            StopGuard();
            lock (hidden) anchors.Clear();
            using (var ready = new ManualResetEvent(false)) {
                guard = new Thread(() => {
                    Message message;
                    PeekMessage(out message,IntPtr.Zero,0,0,0);
                    guardId = GetCurrentThreadId();
                    EventCallback callback = (hook,kind,window,item,child,thread,time) => {
                        if (window==IntPtr.Zero || item!=0 || child!=0 || kind==0x8001) return;
                        try { lock (hidden) Adjust(window,processId,kind==0x8000); } catch (Exception) { }
                    };
                    EventCallback focus = (hook,kind,window,item,child,thread,time) => {
                        try { lock (hidden) ReturnFocus(processId); } catch (Exception) { }
                    };
                    previous = GetForegroundWindow();
                    var events = SetWinEventHook(0x8000,0x8002,IntPtr.Zero,callback,processId,0,0);
                    var changes = SetWinEventHook(3,3,IntPtr.Zero,focus,0,0,0);
                    ready.Set();
                    try { while (GetMessage(out message,IntPtr.Zero,0,0)>0) if (message.Kind==0x113) focus(IntPtr.Zero,0,IntPtr.Zero,0,0,0,0); }
                    finally {
                        if (events!=IntPtr.Zero) UnhookWinEvent(events);
                        if (changes!=IntPtr.Zero) UnhookWinEvent(changes);
                        GC.KeepAlive(callback);
                        GC.KeepAlive(focus);
                    }
                });
                guard.IsBackground = true;
                guard.Start();
                ready.WaitOne();
            }
        }

        void StopGuard() {
            if (guard==null) return;
            PostThreadMessage(guardId,0x12,IntPtr.Zero,IntPtr.Zero);
            guard.Join(2000);
            guard = null;
        }

        // Off-screen browser windows leave the taskbar; windows moved back on-screen regain their original style.
        public int UpdateTaskbar(Process browser) {
            lock (hidden) {
                bool member;
                // A null job handle would make IsProcessInJob match any job.
                if (handle==IntPtr.Zero || browser==null || browser.HasExited ||
                    !IsProcessInJob(browser.Handle,handle,out member) || !member) return 0;
                var changed = 0;
                var seen = new HashSet<IntPtr>();
                EnumWindows((window,data) => {
                    uint owner;
                    GetWindowThreadProcessId(window,out owner);
                    if (owner!=(uint)browser.Id) return true;
                    seen.Add(window);
                    if (Adjust(window,browser.Id,false)) changed++;
                    return true;
                },IntPtr.Zero);
                foreach (var window in new List<IntPtr>(hidden.Keys)) if (!seen.Contains(window)) hidden.Remove(window);
                // The sign-in window may just have moved off-screen while it still had the foreground.
                if (guard!=null) PostThreadMessage(guardId,0x113,IntPtr.Zero,IntPtr.Zero);
                return changed;
            }
        }

        bool Adjust(IntPtr window,int processId,bool created) {
            if (IsIconic(window) || IsHungAppWindow(window)) return false;
            var owner = GetWindow(window,4);
            var owned = anchors.ContainsValue(owner);
            var framed = (GetWindowLong(window,-16) & 0xC00000)==0xC00000;
            if (owner!=IntPtr.Zero && !(owned && framed)) {
                // Browser dialogs are clamped to the screen even when their window is off-screen.
                if (created || !IsWindowVisible(window) || IsIconic(owner) || !Offscreen(owner) || Offscreen(window)) return false;
                return SetWindowPos(window,IntPtr.Zero,-32000,-32000,0,0,0x15);
            }
            if (!framed) return false;
            if (created) {
                // Message-only helper windows are not children of the desktop.
                if (owned || GetAncestor(window,1)!=GetDesktopWindow()) return false;
                var name = new StringBuilder(256);
                GetClassName(window,name,name.Capacity);
                IntPtr anchor;
                uint process;
                if (!anchors.TryGetValue(name.ToString(),out anchor) || !IsWindow(anchor)) {
                    anchors[name.ToString()] = window;
                    return false;
                }
                // Windows opened while sign-in is on screen are for the user.
                if (GetWindowThreadProcessId(anchor,out process)!=GetWindowThreadProcessId(window,out process) ||
                    HasVisibleWindow(processId)) return false;
                SetWindowLongPtr(window,-8,anchor);
                return true;
            }
            if (Offscreen(window)) {
                var style = GetWindowLong(window,-20);
                var next = (style | 0x80) & ~0x40000;
                if (next==style) return false;
                hidden[window]=style;
                // Owned windows have no button to drop; the style also keeps them out of Alt+Tab and next-window activation.
                if (owned) SetWindowLong(window,-20,next);
                else Restyle(window,() => SetWindowLong(window,-20,next));
                return true;
            }
            int original;
            if (!IsWindowVisible(window) || (!hidden.TryGetValue(window,out original) && !owned)) return false;
            Restyle(window,() => {
                if (owned) SetWindowLongPtr(window,-8,IntPtr.Zero);
                if (hidden.ContainsKey(window)) SetWindowLong(window,-20,(GetWindowLong(window,-20) & ~0x40080) | (original & 0x40080));
            });
            hidden.Remove(window);
            // Without the right to take the foreground, Windows can leave the sign-in window behind the one in use.
            SetWindowPos(window,new IntPtr(-1),0,0,0,0,0x13);
            SetWindowPos(window,new IntPtr(-2),0,0,0,0,0x13);
            return true;
        }

        // The browser activates its hidden start window on launch. Keyboard input must stay with the window the user was in.
        void ReturnFocus(int processId) {
            if (retry!=UIntPtr.Zero) { KillTimer(IntPtr.Zero,retry); retry=UIntPtr.Zero; }
            uint process;
            var window = GetForegroundWindow();
            if (window==IntPtr.Zero) return;
            var thread = GetWindowThreadProcessId(window,out process);
            if (process!=(uint)processId) { previous=window; tries=0; return; }
            if (++tries>100 || !IsWindowVisible(previous) || HasVisibleWindow(processId)) return;
            // The browser can take the foreground again while it starts, so look once more shortly.
            retry = SetTimer(IntPtr.Zero,UIntPtr.Zero,50,IntPtr.Zero);
            if (IsHungAppWindow(window)) return;
            // Only a thread that shares input with the foreground window may hand the foreground over.
            var attached = AttachThreadInput(GetCurrentThreadId(),thread,true);
            try { SetForegroundWindow(previous); }
            finally { if (attached) AttachThreadInput(GetCurrentThreadId(),thread,false); }
        }

        static bool Offscreen(IntPtr window) { return MonitorFromWindow(window,0)==IntPtr.Zero; }

        bool HasVisibleWindow(int processId) {
            var found = false;
            EnumWindows((window,data) => {
                uint process;
                GetWindowThreadProcessId(window,out process);
                var owner = GetWindow(window,4);
                found = process==(uint)processId && IsWindowVisible(window) && !IsIconic(window) && !Offscreen(window) &&
                    (owner==IntPtr.Zero || anchors.ContainsValue(owner)) && (GetWindowLong(window,-16) & 0xC00000)==0xC00000;
                return !found;
            },IntPtr.Zero);
            return found;
        }

        static void Restyle(IntPtr window,Action change) {
            // Explorer only updates the button when the window is hidden while it changes.
            var visible = IsWindowVisible(window);
            if (visible) ShowWindow(window,0);
            try {
                change();
                SetWindowPos(window,IntPtr.Zero,0,0,0,0,0x37);
            } finally { if (visible) ShowWindow(window,8); }
        }

        public void Dispose() {
            StopGuard();
            if (handle!=IntPtr.Zero) { CloseHandle(handle); handle=IntPtr.Zero; }
        }
    }
}
