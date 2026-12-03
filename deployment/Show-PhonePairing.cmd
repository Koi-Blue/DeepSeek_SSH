@echo off
powershell.exe -NoProfile -STA -Command "Add-Type -AssemblyName System.Windows.Forms; [void][Windows.Forms.MessageBox]::Show('Open Plugins in DeepSeek Harness and select DSH Remote from your installed plugins. Use the same connection ID and password on both devices.','DSH Remote')"
