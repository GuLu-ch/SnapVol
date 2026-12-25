# SnapVol Windows audio helper.
#
# A small long-lived PowerShell process that talks to the Windows Core Audio
# API (IAudioEndpointVolume) through an in-memory C# interop layer. Node.js
# spawns this once and exchanges one JSON request/response per line over
# stdin/stdout. No native Node addon or compiler is required on Windows.
#
# Protocol (stdin, one request per line):
#   <id> read
#   <id> setVolume <0-100>
#   <id> setMuted <0|1>
#   <id> quit
#
# Response (stdout, one JSON object per line):
#   {"id":1,"ok":true,"data":{"volume":42,"muted":false,"device":"..."}}
#   {"id":1,"ok":false,"error":"..."}

$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
$OutputEncoding = $utf8

$source = @'
using System;
using System.Runtime.InteropServices;
using System.Text;

namespace SnapVol.Audio
{
    [ComImport]
    [Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    internal class MMDeviceEnumeratorComObject
    {
    }

    internal enum EDataFlow
    {
        eRender = 0,
        eCapture = 1,
        eAll = 2
    }

    internal enum ERole
    {
        eConsole = 0,
        eMultimedia = 1,
        eCommunications = 2
    }

    [ComImport]
    [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IMMDeviceEnumerator
    {
        [PreserveSig]
        int EnumAudioEndpoints(EDataFlow dataFlow, int stateMask, out IntPtr devices);

        [PreserveSig]
        int GetDefaultAudioEndpoint(EDataFlow dataFlow, ERole role, out IMMDevice endpoint);
    }

    [ComImport]
    [Guid("D666063F-1587-4E43-81F1-B948E807363F")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IMMDevice
    {
        [PreserveSig]
        int Activate(
            ref Guid iid,
            int dwClsCtx,
            IntPtr pActivationParams,
            [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);

        [PreserveSig]
        int OpenPropertyStore(int stgmAccess, out IPropertyStore properties);

        [PreserveSig]
        int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);

        [PreserveSig]
        int GetState(out int state);
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct PROPERTYKEY
    {
        public Guid fmtid;
        public uint pid;
    }

    [ComImport]
    [Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IPropertyStore
    {
        [PreserveSig]
        int GetCount(out int count);

        [PreserveSig]
        int GetAt(int index, out PROPERTYKEY key);

        [PreserveSig]
        int GetValue(ref PROPERTYKEY key, IntPtr value);

        [PreserveSig]
        int SetValue(ref PROPERTYKEY key, IntPtr value);

        [PreserveSig]
        int Commit();
    }

    [ComImport]
    [Guid("5CDF2C82-841E-4546-9722-0CF74078229A")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IAudioEndpointVolume
    {
        [PreserveSig]
        int RegisterControlChangeNotify(IntPtr notify);

        [PreserveSig]
        int UnregisterControlChangeNotify(IntPtr notify);

        [PreserveSig]
        int GetChannelCount(out uint count);

        [PreserveSig]
        int SetMasterVolumeLevel(float levelDb, IntPtr eventContext);

        [PreserveSig]
        int SetMasterVolumeLevelScalar(float level, IntPtr eventContext);

        [PreserveSig]
        int GetMasterVolumeLevel(out float levelDb);

        [PreserveSig]
        int GetMasterVolumeLevelScalar(out float level);

        [PreserveSig]
        int SetChannelVolumeLevel(uint channel, float levelDb, IntPtr eventContext);

        [PreserveSig]
        int SetChannelVolumeLevelScalar(uint channel, float level, IntPtr eventContext);

        [PreserveSig]
        int GetChannelVolumeLevel(uint channel, out float levelDb);

        [PreserveSig]
        int GetChannelVolumeLevelScalar(uint channel, out float level);

        [PreserveSig]
        int SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, IntPtr eventContext);

        [PreserveSig]
        int GetMute([MarshalAs(UnmanagedType.Bool)] out bool mute);
    }

    public static class Api
    {
        private const int CLSCTX_ALL = 23;
        private const int STGM_READ = 0;
        private const int VT_LPWSTR = 31;
        private const string FALLBACK_DEVICE_NAME = "Windows Default Output";

        [DllImport("ole32.dll")]
        private static extern int PropVariantClear(IntPtr pvar);

        public static string ReadJson()
        {
            IMMDevice device;
            IAudioEndpointVolume endpoint = OpenEndpoint(out device);

            float scalar;
            int hr = endpoint.GetMasterVolumeLevelScalar(out scalar);
            if (hr < 0)
            {
                throw new InvalidOperationException("Failed to read system volume.");
            }

            bool muted;
            hr = endpoint.GetMute(out muted);
            if (hr < 0)
            {
                throw new InvalidOperationException("Failed to read mute state.");
            }

            int volume = (int)Math.Round(scalar * 100.0, MidpointRounding.AwayFromZero);
            if (volume < 0) volume = 0;
            if (volume > 100) volume = 100;

            return "{\"volume\":" + volume
                + ",\"muted\":" + (muted ? "true" : "false")
                + ",\"device\":" + JsonString(GetFriendlyName(device)) + "}";
        }

        public static string SetVolume(int volume)
        {
            if (volume < 0) volume = 0;
            if (volume > 100) volume = 100;

            IMMDevice device;
            IAudioEndpointVolume endpoint = OpenEndpoint(out device);
            int hr = endpoint.SetMasterVolumeLevelScalar(volume / 100.0f, IntPtr.Zero);
            if (hr < 0)
            {
                throw new InvalidOperationException("Failed to set system volume.");
            }
            return ReadJson();
        }

        public static string SetMuted(bool muted)
        {
            IMMDevice device;
            IAudioEndpointVolume endpoint = OpenEndpoint(out device);
            int hr = endpoint.SetMute(muted, IntPtr.Zero);
            if (hr < 0)
            {
                throw new InvalidOperationException("Failed to set mute state.");
            }
            return ReadJson();
        }

        private static IAudioEndpointVolume OpenEndpoint(out IMMDevice device)
        {
            IMMDeviceEnumerator enumerator = (IMMDeviceEnumerator)(new MMDeviceEnumeratorComObject());
            int hr = enumerator.GetDefaultAudioEndpoint(EDataFlow.eRender, ERole.eMultimedia, out device);
            if (hr < 0 || device == null)
            {
                throw new InvalidOperationException("No active audio output device was found.");
            }

            Guid iid = typeof(IAudioEndpointVolume).GUID;
            object activated;
            hr = device.Activate(ref iid, CLSCTX_ALL, IntPtr.Zero, out activated);
            if (hr < 0 || activated == null)
            {
                throw new InvalidOperationException("Could not access the default output device volume control.");
            }
            return (IAudioEndpointVolume)activated;
        }

        private static string GetFriendlyName(IMMDevice device)
        {
            IPropertyStore store = null;
            IntPtr buffer = IntPtr.Zero;
            try
            {
                int hr = device.OpenPropertyStore(STGM_READ, out store);
                if (hr < 0 || store == null)
                {
                    return FALLBACK_DEVICE_NAME;
                }

                PROPERTYKEY key = new PROPERTYKEY();
                key.fmtid = new Guid("a45c254e-df1c-4efd-8020-67d146a850e0");
                key.pid = 14;

                buffer = Marshal.AllocHGlobal(64);
                for (int i = 0; i < 64; i++)
                {
                    Marshal.WriteByte(buffer, i, 0);
                }

                hr = store.GetValue(ref key, buffer);
                if (hr < 0)
                {
                    return FALLBACK_DEVICE_NAME;
                }

                short vt = Marshal.ReadInt16(buffer);
                if (vt == VT_LPWSTR)
                {
                    // The PROPVARIANT union starts at byte 8 on x86 and x64.
                    IntPtr stringPointer = Marshal.ReadIntPtr(buffer, 8);
                    string value = Marshal.PtrToStringUni(stringPointer);
                    if (!string.IsNullOrEmpty(value))
                    {
                        return value;
                    }
                }
                return FALLBACK_DEVICE_NAME;
            }
            catch
            {
                return FALLBACK_DEVICE_NAME;
            }
            finally
            {
                if (buffer != IntPtr.Zero)
                {
                    try { PropVariantClear(buffer); } catch { }
                    Marshal.FreeHGlobal(buffer);
                }
                if (store != null)
                {
                    try { Marshal.ReleaseComObject(store); } catch { }
                }
            }
        }

        private static string JsonString(string value)
        {
            if (value == null)
            {
                return "\"\"";
            }
            StringBuilder builder = new StringBuilder("\"");
            foreach (char c in value)
            {
                switch (c)
                {
                    case '\\': builder.Append("\\\\"); break;
                    case '"': builder.Append("\\\""); break;
                    case '\b': builder.Append("\\b"); break;
                    case '\f': builder.Append("\\f"); break;
                    case '\n': builder.Append("\\n"); break;
                    case '\r': builder.Append("\\r"); break;
                    case '\t': builder.Append("\\t"); break;
                    default:
                        if (c < 32)
                        {
                            builder.Append("\\u").Append(((int)c).ToString("x4"));
                        }
                        else
                        {
                            builder.Append(c);
                        }
                        break;
                }
            }
            return builder.Append("\"").ToString();
        }
    }
}
'@

try {
    Add-Type -TypeDefinition $source -Language CSharp
} catch {
    [Console]::Out.WriteLine((@{ id = 0; ok = $false; error = "Failed to load the Windows audio interop: " + $_.Exception.Message } | ConvertTo-Json -Compress))
    [Console]::Out.Flush()
    exit 1
}

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $line = $line.Trim()
    if ($line -eq '') { continue }

    $parts = $line -split '\s+', 2
    $id = $parts[0]
    $command = ''
    if ($parts.Length -gt 1) { $command = $parts[1].Trim() }

    if ($command -eq 'quit') { break }

    try {
        $data = $null
        if ($command -eq 'read') {
            $data = [SnapVol.Audio.Api]::ReadJson()
        } elseif ($command -match '^setVolume\s+(\d+)$') {
            $data = [SnapVol.Audio.Api]::SetVolume([int]$Matches[1])
        } elseif ($command -match '^setMuted\s+([01])$') {
            $data = [SnapVol.Audio.Api]::SetMuted($Matches[1] -eq '1')
        } else {
            throw "Unknown command: $command"
        }
        [Console]::Out.WriteLine('{"id":' + [int]$id + ',"ok":true,"data":' + $data + '}')
        [Console]::Out.Flush()
    } catch {
        $message = $_.Exception.Message
        if ($_.Exception.InnerException -and $_.Exception.InnerException.Message) {
            $message = $_.Exception.InnerException.Message
        }
        if (-not $message) { $message = 'Windows audio operation failed.' }
        $payload = @{ id = [int]$id; ok = $false; error = $message } | ConvertTo-Json -Compress
        [Console]::Out.WriteLine($payload)
        [Console]::Out.Flush()
    }
}
