; An update keeps how AnonHub was installed (for this user or for everyone, read from the previous installation)
; instead of asking again; for everyone it asks for administrator rights as a fresh installation would.
!macro customInstallMode
  ${if} ${isUpdated}
    ${if} $hasPerMachineInstallation == "1"
      StrCpy $isForceMachineInstall "1"
    ${else}
      StrCpy $isForceCurrentInstall "1"
    ${endif}
  ${endif}
!macroend
