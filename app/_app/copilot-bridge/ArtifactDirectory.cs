using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace CopilotBridge {
    public sealed class ArtifactDirectory : IDisposable {
        private readonly List<SafeFileHandle> handles = new List<SafeFileHandle>();
        private const uint BackupSemantics = 0x02000000;
        private const uint OpenReparsePoint = 0x00200000;

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        private static extern SafeFileHandle CreateFile(string path, uint access, FileShare share,
            IntPtr security, FileMode mode, uint flags, IntPtr template);

        public ArtifactDirectory(string path) {
            try { Pin(new DirectoryInfo(path)); }
            catch { Dispose(); throw; }
        }

        // Keep each ancestor stable from validation through the last CreateNew.
        private void Pin(DirectoryInfo dir) {
            if (dir.Parent == null) return;
            Pin(dir.Parent);
            if (!dir.Exists) dir.Create();
            var handle = CreateFile(dir.FullName, 0, FileShare.Read, IntPtr.Zero,
                FileMode.Open, BackupSemantics | OpenReparsePoint, IntPtr.Zero);
            handles.Add(handle);
            if (handle.IsInvalid || (File.GetAttributes(dir.FullName) &
                (FileAttributes.Directory | FileAttributes.ReparsePoint)) != FileAttributes.Directory)
                throw new IOException();
        }

        public void Dispose() {
            foreach (var handle in handles) handle.Dispose();
        }
    }
}
