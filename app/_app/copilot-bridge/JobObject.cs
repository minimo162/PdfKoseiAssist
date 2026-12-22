using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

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
        [DllImport("kernel32",SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job,IntPtr process);
        [DllImport("kernel32",SetLastError=true,CharSet=CharSet.Unicode)]
        static extern bool CreateProcess(string file,StringBuilder args,IntPtr pa,IntPtr ta,bool inherit,int flags,
            IntPtr env,string cwd,ref Startup start,out Child child);
        [DllImport("kernel32",SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
        [DllImport("kernel32")] static extern bool TerminateProcess(IntPtr process,int exitCode);
        [DllImport("kernel32")] static extern bool CloseHandle(IntPtr handle);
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

        public void Dispose() {
            if (handle!=IntPtr.Zero) { CloseHandle(handle); handle=IntPtr.Zero; }
        }
    }
}
