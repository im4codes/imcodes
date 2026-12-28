#include "third_party/imcodes_remote_desktop/external_display_source.h"

#include <windows.h>

#include <atomic>
#include <chrono>
#include <cmath>
#include <limits>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

#include "test/gtest.h"
#include "third_party/imcodes_remote_desktop/json_protocol.h"

namespace imcodes::rd {
namespace {

class TempDir {
 public:
  explicit TempDir(const std::wstring& suffix) {
    wchar_t base[MAX_PATH]{};
    const DWORD len = GetTempPathW(MAX_PATH, base);
    if (len == 0 || len >= MAX_PATH) return;
    path_ = std::wstring(base) + L"imcodes_ext_disp_test_" +
            std::to_wstring(GetCurrentProcessId()) + L"_" + suffix;
    CreateDirectoryW(path_.c_str(), nullptr);
  }
  ~TempDir() {
    if (path_.empty()) return;
    WIN32_FIND_DATAW data{};
    HANDLE find = FindFirstFileW((path_ + L"\\*").c_str(), &data);
    if (find != INVALID_HANDLE_VALUE) {
      do {
        if (wcscmp(data.cFileName, L".") == 0 ||
            wcscmp(data.cFileName, L"..") == 0) {
          continue;
        }
        DeleteFileW((path_ + L"\\" + data.cFileName).c_str());
      } while (FindNextFileW(find, &data) != FALSE);
      FindClose(find);
    }
    RemoveDirectoryW(path_.c_str());
  }
  const std::wstring& path() const { return path_; }

 private:
  std::wstring path_;
};

void WriteTextFile(const std::wstring& path, const std::string& content) {
  HANDLE file = CreateFileW(path.c_str(), GENERIC_WRITE, 0, nullptr,
                            CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
  ASSERT_NE(file, INVALID_HANDLE_VALUE);
  DWORD written = 0;
  ASSERT_TRUE(WriteFile(file, content.data(),
                        static_cast<DWORD>(content.size()), &written, nullptr));
  ASSERT_EQ(written, content.size());
  CloseHandle(file);
}

std::string MakeDescriptorJson(const std::string& source_id,
                               uint32_t pid,
                               int width = 1280,
                               int height = 720,
                               const std::string& label = "External Display") {
  Json::Value root(Json::objectValue);
  root["sourceId"] = source_id;
  root["label"] = label;
  root["width"] = width;
  root["height"] = height;
  root["pid"] = Json::UInt(pid);
  return WriteJson(root);
}

class PipeServer {
 public:
  explicit PipeServer(const std::wstring& pipe_name, DWORD buffer_bytes = 65536)
      : pipe_name_(pipe_name) {
    pipe_ = CreateNamedPipeW(
        pipe_name_.c_str(),
        PIPE_ACCESS_INBOUND | FILE_FLAG_OVERLAPPED |
            FILE_FLAG_FIRST_PIPE_INSTANCE,
        PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT, 1, 0, buffer_bytes,
        1000, nullptr);
  }
  ~PipeServer() {
    Stop();
    if (pipe_ != INVALID_HANDLE_VALUE) {
      DisconnectNamedPipe(pipe_);
      CloseHandle(pipe_);
    }
  }

  bool valid() const { return pipe_ != INVALID_HANDLE_VALUE; }

  void StartReader() {
    thread_ = std::thread([this] {
      OVERLAPPED connect_ov{};
      connect_ov.hEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
      const BOOL connected = ConnectNamedPipe(pipe_, &connect_ov);
      if (!connected && GetLastError() == ERROR_IO_PENDING) {
        while (!stop_.load()) {
          if (WaitForSingleObject(connect_ov.hEvent, 25) == WAIT_OBJECT_0) {
            break;
          }
        }
      }
      CloseHandle(connect_ov.hEvent);
      if (stop_.load()) return;

      std::string pending;
      char buf[4096];
      while (!stop_.load()) {
        OVERLAPPED read_ov{};
        read_ov.hEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        DWORD read_bytes = 0;
        const BOOL ok = ReadFile(pipe_, buf, sizeof(buf), nullptr, &read_ov);
        if (!ok && GetLastError() == ERROR_IO_PENDING) {
          bool done = false;
          while (!stop_.load()) {
            const DWORD w = WaitForSingleObject(read_ov.hEvent, 25);
            if (w == WAIT_OBJECT_0) {
              done = GetOverlappedResult(pipe_, &read_ov, &read_bytes, FALSE) !=
                     FALSE;
              break;
            }
          }
          if (!done) {
            CancelIoEx(pipe_, &read_ov);
            DWORD ignored = 0;
            GetOverlappedResult(pipe_, &read_ov, &ignored, TRUE);
            CloseHandle(read_ov.hEvent);
            break;
          }
        } else if (ok) {
          if (!GetOverlappedResult(pipe_, &read_ov, &read_bytes, FALSE)) {
            CloseHandle(read_ov.hEvent);
            break;
          }
        } else {
          CloseHandle(read_ov.hEvent);
          break;
        }
        CloseHandle(read_ov.hEvent);
        if (read_bytes == 0) break;
        pending.append(buf, read_bytes);
        size_t nl = 0;
        while ((nl = pending.find('\n')) != std::string::npos) {
          std::lock_guard<std::mutex> lock(mu_);
          lines_.push_back(pending.substr(0, nl));
          pending.erase(0, nl + 1);
        }
      }
    });
  }

  void Stop() {
    stop_.store(true);
    if (thread_.joinable()) thread_.join();
  }

  std::vector<std::string> Lines() const {
    std::lock_guard<std::mutex> lock(mu_);
    return lines_;
  }

  bool WaitForLineCount(size_t count, std::chrono::milliseconds timeout) const {
    const auto deadline = std::chrono::steady_clock::now() + timeout;
    while (std::chrono::steady_clock::now() < deadline) {
      if (Lines().size() >= count) return true;
      std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
    return Lines().size() >= count;
  }

 private:
  std::wstring pipe_name_;
  HANDLE pipe_ = INVALID_HANDLE_VALUE;
  std::atomic<bool> stop_{false};
  std::thread thread_;
  mutable std::mutex mu_;
  std::vector<std::string> lines_;
};

TEST(ExternalDisplaySourceTest, ValidatesSourceIdsAndDerivesFixedObjectNames) {
  EXPECT_TRUE(IsValidExternalDisplaySourceId("a"));
  EXPECT_TRUE(IsValidExternalDisplaySourceId("display_01-main"));
  EXPECT_TRUE(IsValidExternalDisplaySourceId(std::string(48, 'z')));

  EXPECT_FALSE(IsValidExternalDisplaySourceId(""));
  EXPECT_FALSE(IsValidExternalDisplaySourceId(std::string(49, 'a')));
  EXPECT_FALSE(IsValidExternalDisplaySourceId("../escape"));
  EXPECT_FALSE(IsValidExternalDisplaySourceId("a/b"));
  EXPECT_FALSE(IsValidExternalDisplaySourceId("a\\b"));
  EXPECT_FALSE(IsValidExternalDisplaySourceId("a.b"));
  EXPECT_FALSE(IsValidExternalDisplaySourceId("DisplayOne"));
  EXPECT_FALSE(IsValidExternalDisplaySourceId("has space"));

  EXPECT_EQ(DeriveExternalDisplayId("disp_1"), "ext_disp_1");
  EXPECT_EQ(DeriveExternalDisplayPipeName("disp_1"),
            L"\\\\.\\pipe\\imcodes-ext-display-disp_1");
  EXPECT_EQ(DeriveExternalDisplayTextureName("disp_1"),
            L"Local\\imcodes-ext-display-tex-disp_1");
  EXPECT_EQ(DeriveExternalDisplayEventName("disp_1"),
            L"Local\\imcodes-ext-display-evt-disp_1");
  EXPECT_TRUE(DeriveExternalDisplayPipeName("../bad").empty());
}

TEST(ExternalDisplaySourceTest, SanitizesUtf8LabelsAndPreservesBoundaries) {
  EXPECT_EQ(SanitizeExternalDisplayLabel("   Display\t1\r\nTest  "),
            "Display 1 Test");
  EXPECT_EQ(SanitizeExternalDisplayLabel("\x01\x02\x7f"), "");
  const std::string leading_spaces_full = std::string(10, ' ') + std::string(60, 'x');
  EXPECT_EQ(SanitizeExternalDisplayLabel(leading_spaces_full).size(), 60u);
  const std::string multibyte = std::string(62, 'a') + "\xE4\xB8\xAD";  // 3-byte UTF-8
  const std::string truncated = SanitizeExternalDisplayLabel(multibyte);
  EXPECT_EQ(truncated.size(), 62u);
}

TEST(ExternalDisplaySourceTest, ParsesValidDescriptorAndRejectsInvalidPayloads) {
  const auto valid = ParseExternalDisplayDescriptor(
      R"({"version":1,"sourceId":"panel_1","label":"Secondary Panel","width":1920,"height":1080,"dpiScale":1.5,"pid":4242,"useKeyedMutex":false})");
  ASSERT_TRUE(valid.has_value());
  EXPECT_EQ(valid->source_id, "panel_1");
  EXPECT_EQ(valid->display_id, "ext_panel_1");
  EXPECT_EQ(valid->label, "Secondary Panel");
  EXPECT_EQ(valid->width, 1920);
  EXPECT_EQ(valid->height, 1080);
  EXPECT_DOUBLE_EQ(valid->dpi_scale, 1.5);
  EXPECT_EQ(valid->pid, 4242u);
  EXPECT_FALSE(valid->use_keyed_mutex);
  EXPECT_EQ(valid->pipe_name, L"\\\\.\\pipe\\imcodes-ext-display-panel_1");

  // Reject path smuggling / unexpected keys.
  EXPECT_FALSE(ParseExternalDisplayDescriptor(
      R"({"sourceId":"panel_1","label":"X","width":1280,"height":720,"pid":10,"pipeName":"\\\\.\\pipe\\evil"})"));
  // Reject bad version.
  EXPECT_FALSE(ParseExternalDisplayDescriptor(
      R"({"version":2,"sourceId":"panel_1","label":"X","width":1280,"height":720,"pid":10})"));
  // Reject out-of-range dimensions and DPI.
  EXPECT_FALSE(ParseExternalDisplayDescriptor(
      R"({"sourceId":"panel_1","label":"X","width":319,"height":720,"pid":10})"));
  EXPECT_FALSE(ParseExternalDisplayDescriptor(
      R"({"sourceId":"panel_1","label":"X","width":1280,"height":4321,"pid":10})"));
  EXPECT_FALSE(ParseExternalDisplayDescriptor(
      R"({"sourceId":"panel_1","label":"X","width":1280,"height":720,"dpiScale":4.5,"pid":10})"));
  // Reject zero/negative PID.
  EXPECT_FALSE(ParseExternalDisplayDescriptor(
      R"({"sourceId":"panel_1","label":"X","width":1280,"height":720,"pid":0})"));
  EXPECT_FALSE(ParseExternalDisplayDescriptor(
      R"({"sourceId":"panel_1","label":"X","width":1280,"height":720,"pid":-5})"));
  // Reject oversized descriptor (>4096 bytes).
  EXPECT_FALSE(ParseExternalDisplayDescriptor(
      std::string(kMaxExternalDisplayDescriptorBytes + 1, ' ')));
  // Reject traversal sourceId.
  EXPECT_FALSE(ParseExternalDisplayDescriptor(
      R"({"sourceId":"../escape","label":"X","width":1280,"height":720,"pid":10})"));
}

TEST(ExternalDisplaySourceTest, DiscoversSortedCappedSameUserDescriptorsOnly) {
  TempDir dir(L"discover");
  ASSERT_FALSE(dir.path().empty());

  const uint32_t self_pid = static_cast<uint32_t>(GetCurrentProcessId());
  WriteTextFile(dir.path() + L"\\z.json", MakeDescriptorJson("src_e", self_pid));
  WriteTextFile(dir.path() + L"\\a.json", MakeDescriptorJson("src_b", self_pid));
  WriteTextFile(dir.path() + L"\\b.json", MakeDescriptorJson("src_a", self_pid));
  WriteTextFile(dir.path() + L"\\c.json", MakeDescriptorJson("src_c", self_pid));
  WriteTextFile(dir.path() + L"\\d.json", MakeDescriptorJson("src_d", self_pid));
  WriteTextFile(dir.path() + L"\\dup.json", MakeDescriptorJson("src_a", self_pid));
  WriteTextFile(dir.path() + L"\\dead.json", MakeDescriptorJson("src_dead", 999999));
  WriteTextFile(dir.path() + L"\\big.json",
                std::string(kMaxExternalDisplayDescriptorBytes + 64, 'a'));
  WriteTextFile(dir.path() + L"\\bad.json", "{not-json");

  const auto found = DiscoverExternalDisplays(
      dir.path(), [self_pid](uint32_t pid) { return pid == self_pid; });
  ASSERT_EQ(found.size(), kMaxExternalDisplays);
  EXPECT_EQ(found[0].source_id, "src_a");
  EXPECT_EQ(found[1].source_id, "src_b");
  EXPECT_EQ(found[2].source_id, "src_c");
  EXPECT_EQ(found[3].source_id, "src_d");

  // Missing directory cleanly yields empty result.
  EXPECT_TRUE(DiscoverExternalDisplays(dir.path() + L"\\missing").empty());
  EXPECT_TRUE(DiscoverExternalDisplays(L"").empty());
}

TEST(ExternalDisplaySourceTest, EnforcesSameSessionAndLocalSystemOwnerPolicy) {
  // Same user in same session is always allowed (both standard and LocalSystem).
  EXPECT_TRUE(IsAuthorizedExternalDisplayOwner(false, 1, 1, true, false));
  EXPECT_TRUE(IsAuthorizedExternalDisplayOwner(true, 0, 0, true, false));
  EXPECT_TRUE(IsAuthorizedExternalDisplayOwner(true, 1, 1, true, false));

  // Cross-session is ALWAYS rejected, even for matching SID or LocalSystem.
  EXPECT_FALSE(IsAuthorizedExternalDisplayOwner(false, 1, 2, true, true));
  EXPECT_FALSE(IsAuthorizedExternalDisplayOwner(true, 0, 1, true, true));
  EXPECT_FALSE(IsAuthorizedExternalDisplayOwner(true, 1, 2, true, true));
  EXPECT_FALSE(IsAuthorizedExternalDisplayOwner(true, 1, 0, true, true));

  // Non-LocalSystem cannot authorize another user even if session_user_sid matches.
  EXPECT_FALSE(IsAuthorizedExternalDisplayOwner(false, 1, 1, false, false));
  EXPECT_FALSE(IsAuthorizedExternalDisplayOwner(false, 1, 1, false, true));

  // LocalSystem in a valid non-zero interactive session authorizes ONLY that
  // session's active interactive user SID.
  EXPECT_TRUE(IsAuthorizedExternalDisplayOwner(true, 1, 1, false, true));
  EXPECT_TRUE(IsAuthorizedExternalDisplayOwner(true, 2, 2, false, true));
  EXPECT_FALSE(IsAuthorizedExternalDisplayOwner(true, 1, 1, false, false));

  // LocalSystem in Session 0 or invalid session ID fails closed for non-SYSTEM PIDs.
  EXPECT_FALSE(IsAuthorizedExternalDisplayOwner(true, 0, 0, false, true));
  EXPECT_FALSE(IsAuthorizedExternalDisplayOwner(true, 0xFFFFFFFFu, 0xFFFFFFFFu,
                                                false, true));
}

TEST(ExternalDisplaySourceTest, ResolvesExternalDisplaysDirectoryWithPrecedence) {
  // Explicit override wins verbatim (including empty string to disable discovery).
  EXPECT_EQ(
      ResolveExternalDisplaysDirectory(
          L"D:\\custom\\displays", L"C:\\Users\\alice\\AppData\\Local",
          L"C:\\Windows\\System32\\config\\systemprofile\\AppData\\Local"),
      L"D:\\custom\\displays");
  EXPECT_EQ(
      ResolveExternalDisplaysDirectory(
          L"", L"C:\\Users\\alice\\AppData\\Local",
          L"C:\\Windows\\System32\\config\\systemprofile\\AppData\\Local"),
      L"");

  // Interactive session user's LocalAppData overrides process LocalAppData.
  EXPECT_EQ(
      ResolveExternalDisplaysDirectory(
          std::nullopt, L"C:\\Users\\alice\\AppData\\Local",
          L"C:\\Windows\\System32\\config\\systemprofile\\AppData\\Local"),
      L"C:\\Users\\alice\\AppData\\Local\\imcodes\\external-displays");

  // Trailing slash normalization (both backslash and forward slash).
  EXPECT_EQ(ResolveExternalDisplaysDirectory(
                std::nullopt, L"C:\\Users\\alice\\AppData\\Local\\", std::nullopt),
            L"C:\\Users\\alice\\AppData\\Local\\imcodes\\external-displays");
  EXPECT_EQ(ResolveExternalDisplaysDirectory(
                std::nullopt, L"C:/Users/alice/AppData/Local/", std::nullopt),
            L"C:/Users/alice/AppData/Local/imcodes\\external-displays");

  // Falls back to process LocalAppData when session user path is missing or empty.
  EXPECT_EQ(ResolveExternalDisplaysDirectory(
                std::nullopt, std::nullopt, L"C:\\Users\\bob\\AppData\\Local"),
            L"C:\\Users\\bob\\AppData\\Local\\imcodes\\external-displays");
  EXPECT_EQ(ResolveExternalDisplaysDirectory(
                std::nullopt, L"", L"C:\\Users\\bob\\AppData\\Local"),
            L"C:\\Users\\bob\\AppData\\Local\\imcodes\\external-displays");

  // Missing or empty inputs yield empty string.
  EXPECT_EQ(ResolveExternalDisplaysDirectory(std::nullopt, std::nullopt,
                                             std::nullopt),
            L"");
  EXPECT_EQ(ResolveExternalDisplaysDirectory(std::nullopt, L"", L""), L"");
}

TEST(ExternalDisplaySourceTest, RejectsCrossUserOrDeadPid) {
  EXPECT_TRUE(VerifySameUserProcessAlive(static_cast<uint32_t>(GetCurrentProcessId())));
  EXPECT_FALSE(VerifySameUserProcessAlive(0));
  EXPECT_FALSE(VerifySameUserProcessAlive(std::numeric_limits<uint32_t>::max()));
}

TEST(ExternalDisplaySourceTest, ForwardsNdjsonInputOverVerifiedSameUserPipe) {
  const uint32_t self_pid = static_cast<uint32_t>(GetCurrentProcessId());
  const std::string source_id =
      "ut_pipe_" + std::to_string(self_pid);
  const std::wstring pipe_name = DeriveExternalDisplayPipeName(source_id);

  PipeServer server(pipe_name);
  ASSERT_TRUE(server.valid());
  server.StartReader();

  ExternalDisplayTarget target{source_id, self_pid};
  ExternalDisplayInputClient client;
  EXPECT_TRUE(client.SendPointerMove(target, 0.5, 0.3));
  EXPECT_TRUE(client.SendButton(target, "left", true, 0.5, 0.3));
  EXPECT_TRUE(client.SendWheel(target, 0.0, -120.0, 0.5, 0.3));
  EXPECT_TRUE(client.SendKey(target, "KeyA", true, false));
  EXPECT_TRUE(client.SendText(target, "hello"));
  EXPECT_TRUE(client.SendReleaseAll(target));

  // Reject wrong expected PID on a fresh client.
  ExternalDisplayInputClient wrong_pid_client;
  EXPECT_FALSE(wrong_pid_client.SendReleaseAll({source_id, self_pid + 1}));

  // Reject mismatched verifier SID.
  ExternalDisplayInputClient denied_client([](uint32_t) { return false; });
  EXPECT_FALSE(denied_client.SendReleaseAll(target));

  // Reject NaN/out-of-range coordinates without writing.
  EXPECT_FALSE(client.SendPointerMove(target, 1.5, 0.2));
  EXPECT_FALSE(
      client.SendPointerMove(target, std::numeric_limits<double>::quiet_NaN(), 0.2));

  ASSERT_TRUE(server.WaitForLineCount(6, std::chrono::seconds(2)));
  const auto lines = server.Lines();
  ASSERT_EQ(lines.size(), 6u);

  Json::Value parsed;
  ASSERT_TRUE(ParseJson(lines[0], &parsed));
  EXPECT_EQ(parsed["type"].asString(), "pointer_move");
  EXPECT_DOUBLE_EQ(parsed["x"].asDouble(), 0.5);
  EXPECT_DOUBLE_EQ(parsed["y"].asDouble(), 0.3);

  ASSERT_TRUE(ParseJson(lines[1], &parsed));
  EXPECT_EQ(parsed["type"].asString(), "button");
  EXPECT_EQ(parsed["button"].asString(), "left");
  EXPECT_TRUE(parsed["pressed"].asBool());

  ASSERT_TRUE(ParseJson(lines[2], &parsed));
  EXPECT_EQ(parsed["type"].asString(), "wheel");
  EXPECT_DOUBLE_EQ(parsed["deltaY"].asDouble(), -120.0);

  ASSERT_TRUE(ParseJson(lines[3], &parsed));
  EXPECT_EQ(parsed["type"].asString(), "key");
  EXPECT_EQ(parsed["code"].asString(), "KeyA");
  EXPECT_TRUE(parsed["pressed"].asBool());
  EXPECT_FALSE(parsed["repeat"].asBool());

  ASSERT_TRUE(ParseJson(lines[4], &parsed));
  EXPECT_EQ(parsed["type"].asString(), "text");
  EXPECT_EQ(parsed["text"].asString(), "hello");

  ASSERT_TRUE(ParseJson(lines[5], &parsed));
  EXPECT_EQ(parsed["type"].asString(), "release_all");

  client.Disconnect();
  server.Stop();
}

}  // namespace
}  // namespace imcodes::rd
