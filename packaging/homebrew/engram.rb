cask "engram" do
  version "0.1.0"
  sha256 "214b2f95b29e249ed8668ccddc7a9de060b02e2d9e63beac8798254508352aa1"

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
