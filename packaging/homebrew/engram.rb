cask "engram" do
  version "0.2.1"
  sha256 "d8e87224372f76c4cb18532d4f240075ace5b7abc98d9f1a2696f0ad99b8dd0a"

  url "https://github.com/Ani-HQ/engram/releases/download/v#{version}/Edith-macOS-arm64.dmg"
  name "Edith"
  desc "Menu-bar local hub, Keychain credential store, and 2-5ms hooks for Edith"
  homepage "https://engram.ani.computer"

  depends_on macos: ">= :sonoma"

  app "Edith.app"
  binary "#{appdir}/Edith.app/Contents/MacOS/engramd"
  binary "#{appdir}/Edith.app/Contents/MacOS/engram-hook"

  zap trash: [
    "~/.local/share/engram",
    "~/Library/Preferences/computer.ani.edith.menubar.plist",
    "~/Library/Preferences/computer.ani.engram.menubar.plist",
  ]
end
