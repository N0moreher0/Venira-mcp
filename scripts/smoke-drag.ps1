param([string]$Log)
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public class DpiFix { [DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); }'
[DpiFix]::SetProcessDPIAware() | Out-Null
$script:moves = 0
$form = New-Object System.Windows.Forms.Form
$form.Text = 'VENIRA-DRAG-TEST'
$form.StartPosition = 'Manual'
$form.Location = New-Object System.Drawing.Point(200, 200)
$form.Size = New-Object System.Drawing.Size(700, 500)
$form.TopMost = $true
$form.Add_MouseDown({ param($s, $e) $p = [System.Windows.Forms.Cursor]::Position; Add-Content -Path $Log -Value ('down ' + $e.Button + ' ' + $p.X + ' ' + $p.Y) })
$form.Add_MouseMove({ param($s, $e) if ($e.Button -ne 'None') { $script:moves++ } })
$form.Add_MouseUp({ param($s, $e) $p = [System.Windows.Forms.Cursor]::Position; Add-Content -Path $Log -Value ('up ' + $e.Button + ' ' + $p.X + ' ' + $p.Y + ' moves=' + $script:moves) })
$form.Add_Shown({ Add-Content -Path $Log -Value ('bounds ' + $form.Bounds.X + ' ' + $form.Bounds.Y + ' ' + $form.Bounds.Width + ' ' + $form.Bounds.Height); Add-Content -Path $Log -Value 'ready' })
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 30000
$timer.Add_Tick({ $form.Close() })
$timer.Start()
[void]$form.ShowDialog()