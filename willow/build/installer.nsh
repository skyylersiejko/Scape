; Added to electron-builder's installer for Windows, which takes this file by its name.

; The old version can't be removed when another program holds one of its files. electron-builder's own step
; (handleUninstallResult in its installUtil.nsh) then opens a message box, even for an update that nobody is
; waiting for because the game was closed. An update says nothing instead: the old version is still there,
; whole, and finds the new one again. Whoever has started the installer still reads why it stops.
!macro customUnInstallCheck
  ${if} ${errors}
    DetailPrint "The old version's uninstaller could not be started."
  ${elseif} $R0 != 0
    ${ifNot} ${isUpdated}
      MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0"
    ${endIf}
    SetErrorLevel 2
    Quit
  ${endIf}
!macroend
