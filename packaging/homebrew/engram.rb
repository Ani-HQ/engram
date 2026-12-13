cask "engram" do
  version "0.1.0"
  sha256 "f303bf7dcc41ab418be6825c34a9dc7f585bfd009c383f900cba7c8feb9a75f2"

  url "https://github.com/Ani-HQ/engram/releases/download/v#{version}/Engram-macOS-arm64.dmg"
  name "Engram"
  desc "Menu-bar local hub, Keychain credential store, and 2-5ms hooks for Engram"
  homepage "https://engram.ani.computer"

  depends_on macos: ">= :sonoma"

  app "Engram.app"
  binary "#{appdir}/Engram.app/Contents/MacOS/engramd"
  binary "#{appdir}/Engram.app/Contents/MacOS/engram-hook"

  zap trash: [
    "~/.local/share/engram",
    "~/Library/Preferences/computer.ani.engram.menubar.plist",
  ]
end
