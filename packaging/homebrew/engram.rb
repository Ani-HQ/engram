cask "engram" do
  version "0.1.0"
  sha256 "de80cbc45e21cff12325d5c80e5f7ad7395e4064ec625dbae405088faf57eabc"

  url "https://github.com/Ani-HQ/engram/releases/download/v#{version}/Engram-macOS-arm64.dmg"
  name "Edith"
  desc "Menu-bar local hub, Keychain credential store, and 2-5ms hooks for Edith"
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
