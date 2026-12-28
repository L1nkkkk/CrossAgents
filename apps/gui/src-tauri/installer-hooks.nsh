!include "${__FILEDIR__}\binaries\sidecar-hashes.nsh"

; Tauri checks the desktop process only. Link, CLI and Hub may still be
; running, and stopping them would break tunnels and active tasks.
; PREINSTALL runs before Tauri asks whether to close the desktop. Keep the
; original contents at the original path even when that prompt is cancelled.
!macro CA_PrepareSidecar name
  ${If} ${FileExists} "$INSTDIR\${name}"
    ClearErrors
    FileOpen $0 "$INSTDIR\${name}" a
    ${If} ${Errors}
      ; An executing image cannot be overwritten. Swap in a writable copy
      ; on the same volume. The running process keeps the old image mapped.
      ClearErrors
      GetTempFileName $1 "$INSTDIR"
      ${IfNot} ${Errors}
        System::Call 'kernel32::CopyFileW(w "$INSTDIR\${name}", w r1, i 0) i .r0'
        ${If} $0 != 0
          System::Call 'kernel32::ReplaceFileW(w "$INSTDIR\${name}", w r1, w "$1.crossagents-old", i 0, p 0, p 0) i .r0'
          ${If} $0 == 0
            ; ReplaceFile can fail after moving the original.
            ${IfNot} ${FileExists} "$INSTDIR\${name}"
              Rename "$1.crossagents-old" "$INSTDIR\${name}"
            ${EndIf}
          ${EndIf}
        ${EndIf}
        Delete "$1"
      ${Else}
        StrCpy $0 0
      ${EndIf}
      ${If} $0 == 0
        MessageBox MB_ICONSTOP|MB_OK "Cannot prepare ${name} for upgrade. Close applications using it and retry." /SD IDOK
        Abort
      ${EndIf}
    ${Else}
      FileClose $0
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  Push $0
  Push $1
  ; Previous upgrades may still have mapped images. Reclaim only released ones.
  Delete "$INSTDIR\*.tmp.crossagents-old"
  !insertmacro CA_PrepareSidecar "crossagents-link.exe"
  !insertmacro CA_PrepareSidecar "crossagents.exe"
  !insertmacro CA_PrepareSidecar "crossagents-hub.exe"
  Pop $1
  Pop $0
  ClearErrors
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  Delete "$INSTDIR\*.tmp.crossagents-old"
  ClearErrors
!macroend

; An ignored extraction error must not look like a successful upgrade.
; Compare bytes without executing an old or partially extracted sidecar.
; The Hub has its own version. All three hashes come from the version-checked
; bundle inputs. No user-supplied path is interpolated into the command.
!macro NSIS_HOOK_POSTINSTALL
  !getdllversion /Packed "${MAINBINARYSRCPATH}" CA_DESKTOP_
  Push $0
  Push $1
  ClearErrors
  GetDLLVersion "$INSTDIR\${MAINBINARYNAME}.exe" $0 $1
  ${If} ${Errors}
  ${OrIf} $0 != ${CA_DESKTOP_HIGH}
  ${OrIf} $1 != ${CA_DESKTOP_LOW}
    StrCpy $0 "desktop"
  ${Else}
    SetOutPath "$INSTDIR"
    nsExec::ExecToStack /TIMEOUT=30000 `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NonInteractive -NoProfile -Command "if ((Get-FileHash -LiteralPath 'crossagents.exe' -Algorithm SHA256).Hash -ne '${CA_HASH_crossagents}') {exit 1}; if ((Get-FileHash -LiteralPath 'crossagents-link.exe' -Algorithm SHA256).Hash -ne '${CA_HASH_crossagents-link}') {exit 2}; if ((Get-FileHash -LiteralPath 'crossagents-hub.exe' -Algorithm SHA256).Hash -ne '${CA_HASH_crossagents-hub}') {exit 3}; exit 0"`
    Pop $0
    Pop $1
  ${EndIf}
  ${If} $0 != "0"
    DetailPrint "CrossAgents verification failed ($0)."
    MessageBox MB_ICONSTOP|MB_OK "CrossAgents verification failed ($0). Close the affected program and run Setup again. Do not skip files.$\r$\n1 = CLI, 2 = Link, 3 = Hub." /SD IDOK
    SetErrorLevel 2
    Abort
  ${EndIf}
  Pop $1
  Pop $0
!macroend
