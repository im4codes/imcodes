#ifndef IMCODES_REMOTE_DESKTOP_COMMON_LOCAL_INDICATOR_I18N_H_
#define IMCODES_REMOTE_DESKTOP_COMMON_LOCAL_INDICATOR_I18N_H_

#include <array>
#include <cstddef>
#include <cstdint>
#include <string>
#include <string_view>

#include "aidesk_product_name.h"

namespace imcodes::remote_desktop::common {

// Keep strictly ordered as: en, zh-CN, zh-TW, es, ru, ja, ko.
enum class LocalIndicatorLocale {
  kEn = 0,
  kZhCn = 1,
  kZhTw = 2,
  kEs = 3,
  kRu = 4,
  kJa = 5,
  kKo = 6,
};

struct LocalIndicatorStrings {
  const char* surface_name;
  const char* access_paused;
  const char* viewing;
  const char* controlling;
  const char* stop_all;
  const char* confirm_stop_all;
  const char* stopping;
  const char* tooltip_active;
  const char* accessibility_active;
};

// All non-ASCII literals use explicit UTF-8 hex escapes so MSVC/clang-cl
// builds on non-UTF-8 system codepages (e.g. CP936) never corrupt text.
inline constexpr std::array<LocalIndicatorStrings, 7> kLocalIndicatorTable = {{
    // en
    {
        "Remote Desktop",
        "REMOTE ACCESS PAUSED",
        "VIEWING",
        "CONTROLLING",
        "STOP ALL REMOTE SESSIONS",
        "CONFIRM STOP ALL",
        "STOPPING\xE2\x80\xA6",
        "aiDesk.to remote desktop is active",
        "aiDesk.to remote desktop is active. This Mac is being viewed or controlled.",
    },
    // zh-CN
    {
        "\xE8\xBF\x9C\xE7\xA8\x8B\xE6\xA1\x8C\xE9\x9D\xA2",
        "\xE8\xBF\x9C\xE7\xA8\x8B\xE8\xAE\xBF\xE9\x97\xAE\xE5\xB7\xB2\xE6\x9A\x82\xE5\x81\x9C",
        "\xE6\x9F\xA5\xE7\x9C\x8B",
        "\xE6\x8E\xA7\xE5\x88\xB6",
        "\xE5\x81\x9C\xE6\xAD\xA2\xE6\x89\x80\xE6\x9C\x89\xE8\xBF\x9C\xE7\xA8\x8B\xE4\xBC\x9A\xE8\xAF\x9D",
        "\xE5\x86\x8D\xE6\xAC\xA1\xE7\x82\xB9\xE5\x87\xBB\xE7\xA1\xAE\xE8\xAE\xA4\xE5\x81\x9C\xE6\xAD\xA2",
        "\xE6\xAD\xA3\xE5\x9C\xA8\xE5\x81\x9C\xE6\xAD\xA2\xE2\x80\xA6",
        "aiDesk.to \xE8\xBF\x9C\xE7\xA8\x8B\xE6\xA1\x8C\xE9\x9D\xA2\xE6\xAD\xA3\xE5\x9C\xA8\xE8\xBF\x90\xE8\xA1\x8C",
        "aiDesk.to \xE8\xBF\x9C\xE7\xA8\x8B\xE6\xA1\x8C\xE9\x9D\xA2\xE6\xAD\xA3\xE5\x9C\xA8\xE8\xBF\x90\xE8\xA1\x8C\xEF\xBC\x8C\xE6\xAD\xA4 Mac \xE6\xAD\xA3\xE5\x9C\xA8\xE8\xA2\xAB\xE6\x9F\xA5\xE7\x9C\x8B\xE6\x88\x96\xE6\x8E\xA7\xE5\x88\xB6\xE3\x80\x82",
    },
    // zh-TW
    {
        "\xE9\x81\xA0\xE7\xAB\xAF\xE6\xA1\x8C\xE9\x9D\xA2",
        "\xE9\x81\xA0\xE7\xAB\xAF\xE5\xAD\x98\xE5\x8F\x96\xE5\xB7\xB2\xE6\x9A\xAB\xE5\x81\x9C",
        "\xE6\xAA\xA2\xE8\xA6\x96",
        "\xE6\x8E\xA7\xE5\x88\xB6",
        "\xE5\x81\x9C\xE6\xAD\xA2\xE6\x89\x80\xE6\x9C\x89\xE9\x81\xA0\xE7\xAB\xAF\xE5\xB7\xA5\xE4\xBD\x9C\xE9\x9A\x8E\xE6\xAE\xB5",
        "\xE5\x86\x8D\xE6\xAC\xA1\xE9\xBB\x9E\xE6\x93\x8A\xE7\xA2\xBA\xE8\xAA\x8D\xE5\x81\x9C\xE6\xAD\xA2",
        "\xE6\xAD\xA3\xE5\x9C\xA8\xE5\x81\x9C\xE6\xAD\xA2\xE2\x80\xA6",
        "aiDesk.to \xE9\x81\xA0\xE7\xAB\xAF\xE6\xA1\x8C\xE9\x9D\xA2\xE6\xAD\xA3\xE5\x9C\xA8\xE5\x9F\xB7\xE8\xA1\x8C",
        "aiDesk.to \xE9\x81\xA0\xE7\xAB\xAF\xE6\xA1\x8C\xE9\x9D\xA2\xE6\xAD\xA3\xE5\x9C\xA8\xE5\x9F\xB7\xE8\xA1\x8C\xEF\xBC\x8C\xE6\xAD\xA4 Mac \xE6\xAD\xA3\xE5\x9C\xA8\xE8\xA2\xAB\xE6\xAA\xA2\xE8\xA6\x96\xE6\x88\x96\xE6\x8E\xA7\xE5\x88\xB6\xE3\x80\x82",
    },
    // es
    {
        "Escritorio remoto",
        "ACCESO REMOTO EN PAUSA",
        "VIENDO",
        "CONTROLANDO",
        "DETENER TODAS LAS SESIONES REMOTAS",
        "CONFIRMAR DETENER TODO",
        "DETENIENDO\xE2\x80\xA6",
        "El escritorio remoto de aiDesk.to est\xC3\xA1 activo",
        "El escritorio remoto de aiDesk.to est\xC3\xA1 activo. Este Mac est\xC3\xA1 siendo visto o controlado.",
    },
    // ru
    {
        "\xD0\xA3\xD0\xB4\xD0\xB0\xD0\xBB\xD1\x91\xD0\xBD\xD0\xBD\xD1\x8B\xD0\xB9 \xD1\x80\xD0\xB0\xD0\xB1\xD0\xBE\xD1\x87\xD0\xB8\xD0\xB9 \xD1\x81\xD1\x82\xD0\xBE\xD0\xBB",
        "\xD0\xA3\xD0\x94\xD0\x90\xD0\x9B\xD0\x81\xD0\x9D\xD0\x9D\xD0\xAB\xD0\x99 \xD0\x94\xD0\x9E\xD0\xA1\xD0\xA2\xD0\xA3\xD0\x9F \xD0\x9F\xD0\xA0\xD0\x98\xD0\x9E\xD0\xA1\xD0\xA2\xD0\x90\xD0\x9D\xD0\x9E\xD0\x92\xD0\x9B\xD0\x95\xD0\x9D",
        "\xD0\x9F\xD0\xA0\xD0\x9E\xD0\xA1\xD0\x9C\xD0\x9E\xD0\xA2\xD0\xA0",
        "\xD0\xA3\xD0\x9F\xD0\xA0\xD0\x90\xD0\x92\xD0\x9B\xD0\x95\xD0\x9D\xD0\x98\xD0\x95",
        "\xD0\x9E\xD0\xA1\xD0\xA2\xD0\x90\xD0\x9D\xD0\x9E\xD0\x92\xD0\x98\xD0\xA2\xD0\xAC \xD0\x92\xD0\xA1\xD0\x95 \xD0\xA3\xD0\x94\xD0\x90\xD0\x9B\xD0\x81\xD0\x9D\xD0\x9D\xD0\xAB\xD0\x95 \xD0\xA1\xD0\x95\xD0\x90\xD0\x9D\xD0\xA1\xD0\xAB",
        "\xD0\x9F\xD0\x9E\xD0\x94\xD0\xA2\xD0\x92\xD0\x95\xD0\xA0\xD0\x94\xD0\x98\xD0\xA2\xD0\xAC \xD0\x9E\xD0\xA1\xD0\xA2\xD0\x90\xD0\x9D\xD0\x9E\xD0\x92\xD0\x9A\xD0\xA3",
        "\xD0\x9E\xD0\xA1\xD0\xA2\xD0\x90\xD0\x9D\xD0\x9E\xD0\x92\xD0\x9A\xD0\x90\xE2\x80\xA6",
        "\xD0\xA3\xD0\xB4\xD0\xB0\xD0\xBB\xD1\x91\xD0\xBD\xD0\xBD\xD1\x8B\xD0\xB9 \xD1\x80\xD0\xB0\xD0\xB1\xD0\xBE\xD1\x87\xD0\xB8\xD0\xB9 \xD1\x81\xD1\x82\xD0\xBE\xD0\xBB aiDesk.to \xD0\xB0\xD0\xBA\xD1\x82\xD0\xB8\xD0\xB2\xD0\xB5\xD0\xBD",
        "\xD0\xA3\xD0\xB4\xD0\xB0\xD0\xBB\xD1\x91\xD0\xBD\xD0\xBD\xD1\x8B\xD0\xB9 \xD1\x80\xD0\xB0\xD0\xB1\xD0\xBE\xD1\x87\xD0\xB8\xD0\xB9 \xD1\x81\xD1\x82\xD0\xBE\xD0\xBB aiDesk.to \xD0\xB0\xD0\xBA\xD1\x82\xD0\xB8\xD0\xB2\xD0\xB5\xD0\xBD. \xD0\xAD\xD1\x82\xD0\xBE\xD1\x82 Mac \xD1\x81\xD0\xB5\xD0\xB9\xD1\x87\xD0\xB0\xD1\x81 \xD0\xBF\xD1\x80\xD0\xBE\xD1\x81\xD0\xBC\xD0\xB0\xD1\x82\xD1\x80\xD0\xB8\xD0\xB2\xD0\xB0\xD0\xB5\xD1\x82\xD1\x81\xD1\x8F \xD0\xB8\xD0\xBB\xD0\xB8 \xD1\x83\xD0\xBF\xD1\x80\xD0\xB0\xD0\xB2\xD0\xBB\xD1\x8F\xD0\xB5\xD1\x82\xD1\x81\xD1\x8F.",
    },
    // ja
    {
        "\xE3\x83\xAA\xE3\x83\xA2\xE3\x83\xBC\xE3\x83\x88\xE3\x83\x87\xE3\x82\xB9\xE3\x82\xAF\xE3\x83\x88\xE3\x83\x83\xE3\x83\x97",
        "\xE3\x83\xAA\xE3\x83\xA2\xE3\x83\xBC\xE3\x83\x88\xE3\x82\xA2\xE3\x82\xAF\xE3\x82\xBB\xE3\x82\xB9\xE4\xB8\x80\xE6\x99\x82\xE5\x81\x9C\xE6\xAD\xA2\xE4\xB8\xAD",
        "\xE9\x96\xB2\xE8\xA6\xA7\xE4\xB8\xAD",
        "\xE6\x93\x8D\xE4\xBD\x9C\xE4\xB8\xAD",
        "\xE3\x81\x99\xE3\x81\xB9\xE3\x81\xA6\xE3\x81\xAE\xE3\x83\xAA\xE3\x83\xA2\xE3\x83\xBC\xE3\x83\x88\xE3\x82\xBB\xE3\x83\x83\xE3\x82\xB7\xE3\x83\xA7\xE3\x83\xB3\xE3\x82\x92\xE5\x81\x9C\xE6\xAD\xA2",
        "\xE3\x81\x99\xE3\x81\xB9\xE3\x81\xA6\xE5\x81\x9C\xE6\xAD\xA2\xE3\x82\x92\xE7\xA2\xBA\xE8\xAA\x8D",
        "\xE5\x81\x9C\xE6\xAD\xA2\xE4\xB8\xAD\xE2\x80\xA6",
        "aiDesk.to \xE3\x83\xAA\xE3\x83\xA2\xE3\x83\xBC\xE3\x83\x88\xE3\x83\x87\xE3\x82\xB9\xE3\x82\xAF\xE3\x83\x88\xE3\x83\x83\xE3\x83\x97\xE3\x81\x8C\xE6\x9C\x89\xE5\x8A\xB9\xE3\x81\xA7\xE3\x81\x99",
        "aiDesk.to \xE3\x83\xAA\xE3\x83\xA2\xE3\x83\xBC\xE3\x83\x88\xE3\x83\x87\xE3\x82\xB9\xE3\x82\xAF\xE3\x83\x88\xE3\x83\x83\xE3\x83\x97\xE3\x81\x8C\xE6\x9C\x89\xE5\x8A\xB9\xE3\x81\xA7\xE3\x81\x99\xE3\x80\x82\xE3\x81\x93\xE3\x81\xAE Mac \xE3\x81\xAF\xE9\x96\xB2\xE8\xA6\xA7\xE3\x81\xBE\xE3\x81\x9F\xE3\x81\xAF\xE6\x93\x8D\xE4\xBD\x9C\xE3\x81\x95\xE3\x82\x8C\xE3\x81\xA6\xE3\x81\x84\xE3\x81\xBE\xE3\x81\x99\xE3\x80\x82",
    },
    // ko
    {
        "\xEC\x9B\x90\xEA\xB2\xA9 \xEB\x8D\xB0\xEC\x8A\xA4\xED\x81\xAC\xED\x86\xB1",
        "\xEC\x9B\x90\xEA\xB2\xA9 \xEC\x95\xA1\xEC\x84\xB8\xEC\x8A\xA4 \xEC\x9D\xBC\xEC\x8B\x9C \xEC\xA4\x91\xEC\xA7\x80\xEB\x90\xA8",
        "\xEB\xB3\xB4\xEB\x8A\x94 \xEC\xA4\x91",
        "\xEC\xA0\x9C\xEC\x96\xB4 \xEC\xA4\x91",
        "\xEB\xAA\xA8\xEB\x93\xA0 \xEC\x9B\x90\xEA\xB2\xA9 \xEC\x84\xB8\xEC\x85\x98 \xEC\xA4\x91\xEC\xA7\x80",
        "\xEB\xAA\xA8\xEB\x91\x90 \xEC\xA4\x91\xEC\xA7\x80 \xED\x99\x95\xEC\x9D\xB8",
        "\xEC\xA4\x91\xEC\xA7\x80 \xEC\xA4\x91\xE2\x80\xA6",
        "aiDesk.to \xEC\x9B\x90\xEA\xB2\xA9 \xEB\x8D\xB0\xEC\x8A\xA4\xED\x81\xAC\xED\x86\xB1\xEC\x9D\xB4 \xED\x99\x9C\xEC\x84\xB1\xED\x99\x94\xEB\x90\x98\xEC\x97\x88\xEC\x8A\xB5\xEB\x8B\x88\xEB\x8B\xA4",
        "aiDesk.to \xEC\x9B\x90\xEA\xB2\xA9 \xEB\x8D\xB0\xEC\x8A\xA4\xED\x81\xAC\xED\x86\xB1\xEC\x9D\xB4 \xED\x99\x9C\xEC\x84\xB1\xED\x99\x94\xEB\x90\x98\xEC\x97\x88\xEC\x8A\xB5\xEB\x8B\x88\xEB\x8B\xA4. \xEC\x9D\xB4 Mac\xEC\x9D\xB4 \xEC\x9B\x90\xEA\xB2\xA9\xEC\x9C\xBC\xEB\xA1\x9C \xEC\xA1\xB0\xED\x9A\x8C\xEB\x90\x98\xEA\xB1\xB0\xEB\x82\x98 \xEC\xA0\x9C\xEC\x96\xB4\xEB\x90\x98\xEA\xB3\xA0 \xEC\x9E\x88\xEC\x8A\xB5\xEB\x8B\x88\xEB\x8B\xA4.",
    },
}};

namespace detail {

inline char ToLowerAscii(char ch) noexcept {
  return (ch >= 'A' && ch <= 'Z') ? static_cast<char>(ch - 'A' + 'a') : ch;
}

inline bool EqualsLowerAscii(std::string_view token,
                             std::string_view lower_target) noexcept {
  if (token.size() != lower_target.size()) return false;
  for (std::size_t i = 0; i < token.size(); ++i) {
    if (ToLowerAscii(token[i]) != lower_target[i]) return false;
  }
  return true;
}

}  // namespace detail

inline LocalIndicatorLocale ParseLocalIndicatorLocale(std::string_view tag) noexcept {
  while (!tag.empty() &&
         (tag.front() == ' ' || tag.front() == '\t' || tag.front() == '\r' ||
          tag.front() == '\n')) {
    tag.remove_prefix(1);
  }
  while (!tag.empty() &&
         (tag.back() == ' ' || tag.back() == '\t' || tag.back() == '\r' ||
          tag.back() == '\n')) {
    tag.remove_suffix(1);
  }
  // Strip POSIX charset (.UTF-8) or modifier (@euro) suffixes before parsing subtags.
  const std::size_t suffix_pos = tag.find_first_of(".@");
  if (suffix_pos != std::string_view::npos) {
    tag = tag.substr(0, suffix_pos);
  }
  if (tag.empty()) return LocalIndicatorLocale::kEn;

  auto next_subtag = [](std::string_view& rest) -> std::string_view {
    while (!rest.empty() && (rest.front() == '-' || rest.front() == '_')) {
      rest.remove_prefix(1);
    }
    const std::size_t sep = rest.find_first_of("-_");
    if (sep == std::string_view::npos) {
      const std::string_view part = rest;
      rest = {};
      return part;
    }
    const std::string_view part = rest.substr(0, sep);
    rest.remove_prefix(sep + 1);
    return part;
  };

  std::string_view rest = tag;
  const std::string_view primary = next_subtag(rest);
  if (detail::EqualsLowerAscii(primary, "zh")) {
    while (!rest.empty()) {
      const std::string_view subtag = next_subtag(rest);
      if (detail::EqualsLowerAscii(subtag, "hans") ||
          detail::EqualsLowerAscii(subtag, "cn") ||
          detail::EqualsLowerAscii(subtag, "sg")) {
        return LocalIndicatorLocale::kZhCn;
      }
      if (detail::EqualsLowerAscii(subtag, "hant") ||
          detail::EqualsLowerAscii(subtag, "tw") ||
          detail::EqualsLowerAscii(subtag, "hk") ||
          detail::EqualsLowerAscii(subtag, "mo")) {
        return LocalIndicatorLocale::kZhTw;
      }
    }
    return LocalIndicatorLocale::kZhCn;
  }
  if (detail::EqualsLowerAscii(primary, "es")) return LocalIndicatorLocale::kEs;
  if (detail::EqualsLowerAscii(primary, "ru")) return LocalIndicatorLocale::kRu;
  if (detail::EqualsLowerAscii(primary, "ja")) return LocalIndicatorLocale::kJa;
  if (detail::EqualsLowerAscii(primary, "ko")) return LocalIndicatorLocale::kKo;
  return LocalIndicatorLocale::kEn;
}

inline const LocalIndicatorStrings& GetLocalIndicatorStrings(
    LocalIndicatorLocale locale) noexcept {
  const auto index = static_cast<std::size_t>(locale);
  if (index >= kLocalIndicatorTable.size()) {
    return kLocalIndicatorTable[0];
  }
  return kLocalIndicatorTable[index];
}

inline std::string FormatLocalIndicatorHeading(LocalIndicatorLocale locale) {
  const auto& strings = GetLocalIndicatorStrings(locale);
  return std::string(kAiDeskProductName) + "  \xC2\xB7  " +
         strings.surface_name;
}

inline std::string FormatLocalIndicatorDetail(LocalIndicatorLocale locale,
                                              bool paused,
                                              std::uint32_t viewers,
                                              std::uint32_t controllers) {
  const auto& strings = GetLocalIndicatorStrings(locale);
  if (paused) return std::string(strings.access_paused);
  return std::to_string(viewers) + " " + strings.viewing + "  \xC2\xB7  " +
         std::to_string(controllers) + " " + strings.controlling;
}

inline std::string FormatLocalIndicatorStopLabel(LocalIndicatorLocale locale,
                                                 bool stopping,
                                                 bool confirming) {
  const auto& strings = GetLocalIndicatorStrings(locale);
  if (stopping) return std::string(strings.stopping);
  if (confirming) return std::string(strings.confirm_stop_all);
  return std::string(strings.stop_all);
}

inline std::string FormatLocalIndicatorTooltip(LocalIndicatorLocale locale,
                                               bool paused,
                                               std::uint32_t viewers,
                                               std::uint32_t controllers) {
  const auto& strings = GetLocalIndicatorStrings(locale);
  if (paused) {
    return FormatLocalIndicatorHeading(locale) + " \xE2\x80\x94 " +
           strings.access_paused;
  }
  if (viewers == 0 && controllers == 0) {
    return std::string(strings.tooltip_active);
  }
  return std::string(strings.tooltip_active) + " (" +
         FormatLocalIndicatorDetail(locale, false, viewers, controllers) + ")";
}

inline std::string FormatLocalIndicatorAccessibilityLabel(
    LocalIndicatorLocale locale,
    bool paused,
    std::uint32_t viewers,
    std::uint32_t controllers) {
  const auto& strings = GetLocalIndicatorStrings(locale);
  if (paused) {
    return FormatLocalIndicatorHeading(locale) + " \xE2\x80\x94 " +
           strings.access_paused;
  }
  if (viewers == 0 && controllers == 0) {
    return std::string(strings.accessibility_active);
  }
  return std::string(strings.accessibility_active) + " (" +
         FormatLocalIndicatorDetail(locale, false, viewers, controllers) + ")";
}

inline std::string FormatLocalIndicatorViewerCountLabel(
    LocalIndicatorLocale locale,
    std::uint32_t viewers) {
  return std::string(GetLocalIndicatorStrings(locale).viewing) + ": " +
         std::to_string(viewers);
}

inline std::string FormatLocalIndicatorControllerCountLabel(
    LocalIndicatorLocale locale,
    std::uint32_t controllers) {
  return std::string(GetLocalIndicatorStrings(locale).controlling) + ": " +
         std::to_string(controllers);
}

}  // namespace imcodes::remote_desktop::common

#endif  // IMCODES_REMOTE_DESKTOP_COMMON_LOCAL_INDICATOR_I18N_H_
