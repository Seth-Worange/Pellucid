# Assisted installation, always in the current user's context.
!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend

!define PELLUCID_RUN "Software\Microsoft\Windows\CurrentVersion\Run"

# Old uninstallers recursively remove the registered install directory, even
# when the new version is installed elsewhere. Check it BEFORE invoking them.
!macro libraryGuard prefix
  Function ${prefix}CheckLibraryTree
    Exch $0
    Push $1
    Push $2
    Push $3
    Push $4
    System::Call 'kernel32::GetFileAttributesW(w r0) i .r3'
    IntOp $3 $3 & 0x400
    StrCmp $3 0 +2
      Goto unsafe
    ClearErrors
    FindFirst $1 $2 "$0\*"
    IfErrors unsafe
    scan:
      StrCmp $2 "" done
      StrCmp $2 "." next
      StrCmp $2 ".." next
      StrCmp $2 "pellucid.sqlite" unsafe
      StrCmp $2 "Pellucid Data" unsafe
      StrCpy $3 "$0\$2"
      StrLen $4 $3
      IntCmp $4 1000 unsafe +1 unsafe
      System::Call 'kernel32::GetFileAttributesW(w r3) i .r4'
      StrCmp $4 -1 unsafe
      IntOp $4 $4 & 0x10
      StrCmp $4 0 next
      Push $3
      Call ${prefix}CheckLibraryTree
    next:
      FindNext $1 $2
      Goto scan
    unsafe:
      MessageBox MB_OK|MB_ICONSTOP "$(LibraryInside)$\r$\n$0"
      SetErrorLevel 2
      Quit
    done:
      FindClose $1
      Pop $4
      Pop $3
      Pop $2
      Pop $1
      Pop $0
      ClearErrors
  FunctionEnd
!macroend

!macro customHeader
  LangString LibraryInside 1033 "Cannot safely replace this folder. Move any Pellucid libraries and backups outside the installation folder first."
  LangString LibraryInside 2052 "为保护资料，已停止操作。请先将资料库和备份移出安装目录，再重试。"
  !ifdef BUILD_UNINSTALLER
    !insertmacro libraryGuard "un."
  !else
    !insertmacro libraryGuard ""
  !endif
!macroend

!ifndef BUILD_UNINSTALLER
  LangString PathTitle 1033 "Install Pellucid"
  LangString PathTitle 2052 "安装 Pellucid"
  LangString PathText 1033 "Choose a folder for the application. Your library stays in your user profile."
  LangString PathText 2052 "选择程序的安装位置。已有资料库将保留在原处。"
  LangString FolderBusy 1033 "This folder already contains files. Choose an empty folder."
  LangString FolderBusy 2052 "这个文件夹已有其他文件，请选择空文件夹。"
  LangString NoAccess 1033 "Cannot write to this folder. Choose another location."
  LangString NoAccess 2052 "无法写入此文件夹，请选择其他位置。"
  LangString OptionsTitle 1033 "Shortcuts and startup"
  LangString OptionsTitle 2052 "快捷方式与启动"
  LangString DesktopLink 1033 "Create a desktop shortcut"
  LangString DesktopLink 2052 "创建桌面快捷方式"
  LangString MenuLink 1033 "Add to the Start menu"
  LangString MenuLink 2052 "添加到开始菜单"
  LangString StartAtLogin 1033 "Start Pellucid when I sign in"
  LangString StartAtLogin 2052 "登录 Windows 时启动 Pellucid"
  LangString ExtensionLabel 1033 "Include the Chrome / Edge extension files"
  LangString ExtensionLabel 2052 "包含 Chrome / Edge 扩展文件"
  Var extensionBox
  Var wantExtension
  Var desktopBox
  Var menuBox
  Var loginBox
  Var wantDesktop
  Var wantMenu
  Var wantLogin
!endif

# Supply the directory page here to attach a leave validator before NSIS
# can uninstall an existing copy. Never adopt a populated portable folder.
!macro customPageAfterChangeDir
  !insertmacro skipPageIfUpdated
  !define MUI_PAGE_HEADER_TEXT "$(PathTitle)"
  !define MUI_PAGE_HEADER_SUBTEXT "Pellucid ${VERSION}"
  !define MUI_DIRECTORYPAGE_TEXT_TOP "$(PathText)"
  !define MUI_PAGE_CUSTOMFUNCTION_LEAVE ValidateDirectoryPage
  !insertmacro MUI_PAGE_DIRECTORY
  Page custom ShowPreferences SavePreferences

  Function ValidateDirectoryPage
    # The edit field can be newer than INSTDIR when leaving a MUI directory page.
    ${NSD_GetText} $mui.DirectoryPage.Directory $0
    GetFullPathName $INSTDIR "$0"
    Call ValidatePellucidFolder
  FunctionEnd

  Function ValidatePellucidFolder
    ${If} $INSTDIR == ""
    ${OrIf} $INSTDIR == "$APPDATA\Pellucid"
      MessageBox MB_OK|MB_ICONEXCLAMATION "$(NoAccess)" /SD IDOK
      Abort
    ${EndIf}
    ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
    ${If} $0 == $INSTDIR
    ${AndIf} ${FileExists} "$INSTDIR\${UNINSTALL_FILENAME}"
      Return
    ${EndIf}
    FindFirst $0 $1 "$INSTDIR\*"
    ${DoWhile} $1 != ""
      ${If} $1 != "."
      ${AndIf} $1 != ".."
        FindClose $0
        MessageBox MB_OK|MB_ICONEXCLAMATION "$(FolderBusy)" /SD IDOK
        Abort
      ${EndIf}
      FindNext $0 $1
    ${Loop}
    FindClose $0
    ClearErrors
    CreateDirectory "$INSTDIR"
    GetTempFileName $0 "$INSTDIR"
    ${If} ${Errors}
      MessageBox MB_OK|MB_ICONEXCLAMATION "$(NoAccess)" /SD IDOK
      Abort
    ${EndIf}
    Delete "$0"
  FunctionEnd

  Function ShowPreferences
    ${If} ${isUpdated}
    ${OrIf} $perUserInstallationFolder != ""
      Abort
    ${EndIf}
    !insertmacro MUI_HEADER_TEXT "$(OptionsTitle)" "Pellucid ${VERSION}"
    nsDialogs::Create 1018
    Pop $0
    ${NSD_CreateCheckbox} 8u 12u 278u 16u "$(DesktopLink)"
    Pop $desktopBox
    ${NSD_CreateCheckbox} 8u 36u 278u 16u "$(MenuLink)"
    Pop $menuBox
    ${NSD_CreateCheckbox} 8u 60u 278u 16u "$(StartAtLogin)"
    Pop $loginBox
    ${NSD_CreateCheckbox} 8u 84u 278u 16u "$(ExtensionLabel)"
    Pop $extensionBox
    ${NSD_SetState} $extensionBox $wantExtension
    ${NSD_SetState} $desktopBox $wantDesktop
    ${NSD_SetState} $menuBox $wantMenu
    ${NSD_SetState} $loginBox $wantLogin
    nsDialogs::Show
  FunctionEnd

  Function SavePreferences
    # Recheck the final destination before the install section runs.
    Call ValidatePellucidFolder
    ${NSD_GetState} $extensionBox $wantExtension
    ${NSD_GetState} $desktopBox $wantDesktop
    ${NSD_GetState} $menuBox $wantMenu
    ${NSD_GetState} $loginBox $wantLogin
  FunctionEnd
!macroend

!macro customInit
  ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${If} $0 != ""
  ${AndIf} ${FileExists} "$0\*"
    Push $0
    Call CheckLibraryTree
  ${EndIf}
  ReadRegStr $wantExtension HKCU "${INSTALL_REGISTRY_KEY}" BundleExtension
  ${If} $wantExtension == ""
    StrCpy $wantExtension ${BST_CHECKED}
  ${EndIf}
  StrCpy $wantDesktop ${BST_CHECKED}
  StrCpy $wantMenu ${BST_CHECKED}
  StrCpy $wantLogin ${BST_UNCHECKED}
  ${If} ${Silent}
    Call ValidatePellucidFolder
  ${EndIf}
!macroend

!macro customInstall
  WriteRegStr HKCU "${INSTALL_REGISTRY_KEY}" BundleExtension "$wantExtension"
  ${If} $wantExtension == ${BST_CHECKED}
    SetOutPath "$INSTDIR\ChromeExtension"
    File /r "${PELLUCID_EXTENSION}\*"
    SetOutPath "$INSTDIR"
  ${EndIf}
  ${If} $wantDesktop == ${BST_UNCHECKED}
    Delete "$newDesktopLink"
  ${EndIf}
  ${If} $wantMenu == ${BST_UNCHECKED}
    Delete "$newStartMenuLink"
    StrCpy $launchLink "$appExe"
  ${EndIf}
  ReadRegStr $0 HKCU "${PELLUCID_RUN}" "Pellucid"
  ${If} $wantLogin == ${BST_CHECKED}
  ${OrIf} $0 != ""
    WriteRegStr HKCU "${PELLUCID_RUN}" "Pellucid" '"$appExe"'
  ${EndIf}
!macroend

!macro customUnInstall
  Push $INSTDIR
  Call un.CheckLibraryTree
  ${IfNot} ${isUpdated}
    DeleteRegValue HKCU "${PELLUCID_RUN}" "Pellucid"
  ${EndIf}
!macroend
