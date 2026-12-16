#include "third_party/imcodes_remote_desktop/json_protocol.h"

#include "test/gtest.h"

namespace imcodes::rd {
namespace {

constexpr int64_t kNowMs = 1'000'000;

Json::Value AuthorityBase(const char* type) {
  Json::Value root(Json::objectValue);
  root["type"] = type;
  root["requestId"] = "request_12345678";
  root["sessionId"] = "session_12345678";
  root["capability"] = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  return root;
}

TEST(JsonProtocolTest, AcceptsOnlyExactBoundedPrepareAuthority) {
  Json::Value root = AuthorityBase(kPrepareType);
  root["expiresAt"] = Json::Int64(kNowMs + 120'000);
  root["leaseExpiresAt"] = Json::Int64(kNowMs + 15'000);
  root["daemonGeneration"] = 7;
  root["routeGeneration"] = Json::Int64(19);
  root["mode"] = kViewMode;
  root["inputEpoch"] = 0;
  root["reconnectAttempt"] = 3;
  Json::Value ice(Json::arrayValue);
  ice.append("stun:stun.example.test:3478");
  root["iceServers"] = ice;

  const auto parsed = ParseServiceSignal(root, kNowMs);
  ASSERT_TRUE(parsed.has_value());
  EXPECT_EQ(parsed->kind, Signal::Kind::kPrepare);
  EXPECT_EQ(parsed->authority.daemon_generation, 7);
  ASSERT_TRUE(parsed->authority.route_generation.has_value());
  EXPECT_EQ(*parsed->authority.route_generation, 19);
  EXPECT_EQ(parsed->authority.reconnect_attempt, 3);

  root["reconnectAttempt"] = 4;
  EXPECT_FALSE(ParseServiceSignal(root, kNowMs).has_value());
  root["reconnectAttempt"] = 3;

  root["unexpected"] = true;
  EXPECT_FALSE(ParseServiceSignal(root, kNowMs).has_value());
}

TEST(JsonProtocolTest, LegacyPrepareWithoutRouteGenerationRemainsParseable) {
  Json::Value root = AuthorityBase(kPrepareType);
  root["expiresAt"] = Json::Int64(kNowMs + 120'000);
  root["leaseExpiresAt"] = Json::Int64(kNowMs + 15'000);
  root["daemonGeneration"] = 7;
  root["mode"] = kViewMode;
  root["inputEpoch"] = 0;
  Json::Value ice(Json::arrayValue);
  ice.append("stun:stun.example.test:3478");
  root["iceServers"] = ice;

  const auto parsed = ParseServiceSignal(root, kNowMs);
  ASSERT_TRUE(parsed.has_value());
  EXPECT_FALSE(parsed->authority.route_generation.has_value());
}

TEST(JsonProtocolTest, AcceptsCredentialLessIceObjectsOnlyWhenWhole) {
  const auto prepare_with = [](const Json::Value& entry) {
    Json::Value root = AuthorityBase(kPrepareType);
    root["expiresAt"] = Json::Int64(kNowMs + 60'000);
    root["leaseExpiresAt"] = Json::Int64(kNowMs + 30'000);
    root["daemonGeneration"] = 7;
    root["mode"] = kControlMode;
    root["inputEpoch"] = 1;
    Json::Value ice(Json::arrayValue);
    ice.append(entry);
    root["iceServers"] = ice;
    return ParseServiceSignal(root, kNowMs);
  };

  // A STUN object carries no credentials; the shared contract accepts it.
  Json::Value stun(Json::objectValue);
  stun["urls"] = Json::Value(Json::arrayValue);
  stun["urls"].append("stun:stun.example.test:3478");
  const auto accepted = prepare_with(stun);
  ASSERT_TRUE(accepted.has_value());
  ASSERT_EQ(accepted->authority.ice_servers.size(), 1u);
  EXPECT_TRUE(accepted->authority.ice_servers[0].username.empty());

  // TURN with both credentials still parses.
  Json::Value turn = stun;
  turn["urls"][0] = "turn:turn.example.test:3478";
  turn["username"] = "user";
  turn["credential"] = "pass";
  EXPECT_TRUE(prepare_with(turn).has_value());

  // Half a credential pair is malformed.
  Json::Value half = stun;
  half["username"] = "user";
  EXPECT_FALSE(prepare_with(half).has_value());
}

TEST(JsonProtocolTest, RejectsMalformedRouteGeneration) {
  Json::Value root = AuthorityBase(kPrepareType);
  root["expiresAt"] = Json::Int64(kNowMs + 120'000);
  root["leaseExpiresAt"] = Json::Int64(kNowMs + 15'000);
  root["daemonGeneration"] = 7;
  root["mode"] = kViewMode;
  root["inputEpoch"] = 0;
  Json::Value ice(Json::arrayValue);
  ice.append("stun:stun.example.test:3478");
  root["iceServers"] = ice;

  root["routeGeneration"] = Json::Int64(-1);
  EXPECT_FALSE(ParseServiceSignal(root, kNowMs).has_value());
  root["routeGeneration"] = Json::Int64(9'007'199'254'740'992LL);
  EXPECT_FALSE(ParseServiceSignal(root, kNowMs).has_value());
  root["routeGeneration"] = "19";
  EXPECT_FALSE(ParseServiceSignal(root, kNowMs).has_value());
}

TEST(JsonProtocolTest, AcceptsDefaultControlPrepareAuthority) {
  Json::Value root = AuthorityBase(kPrepareType);
  root["expiresAt"] = Json::Int64(kNowMs + 120'000);
  root["leaseExpiresAt"] = Json::Int64(kNowMs + 15'000);
  root["daemonGeneration"] = 7;
  root["routeGeneration"] = Json::Int64(23);
  root["mode"] = kControlMode;
  root["inputEpoch"] = 1;
  Json::Value ice(Json::arrayValue);
  ice.append("stun:stun.example.test:3478");
  root["iceServers"] = ice;

  const auto parsed = ParseServiceSignal(root, kNowMs);
  ASSERT_TRUE(parsed.has_value());
  EXPECT_EQ(parsed->authority.mode, kControlMode);
  EXPECT_EQ(parsed->authority.input_epoch, 1);
}

TEST(JsonProtocolTest, RejectsExpiredAndOverlongLeaseAuthorities) {
  Json::Value root = AuthorityBase(kLeaseType);
  root["leaseExpiresAt"] = Json::Int64(kNowMs);
  root["daemonGeneration"] = 7;
  root["mode"] = kViewMode;
  root["inputEpoch"] = 0;
  EXPECT_FALSE(ParseServiceSignal(root, kNowMs).has_value());

  root["leaseExpiresAt"] = Json::Int64(kNowMs + kLeaseMaxFutureMs + 1);
  EXPECT_FALSE(ParseServiceSignal(root, kNowMs).has_value());
}

TEST(JsonProtocolTest, AcceptsTheBoundedSixtySecondControllerLease) {
  Json::Value root = AuthorityBase(kLeaseType);
  root["leaseExpiresAt"] = Json::Int64(kNowMs + 60'000);
  root["daemonGeneration"] = 7;
  root["routeGeneration"] = Json::Int64(23);
  root["mode"] = kViewMode;
  root["inputEpoch"] = 0;

  const auto parsed = ParseServiceSignal(root, kNowMs);
  ASSERT_TRUE(parsed.has_value());
  EXPECT_EQ(parsed->authority.lease_expires_at_ms, kNowMs + 60'000);
  ASSERT_TRUE(parsed->authority.route_generation.has_value());
  EXPECT_EQ(*parsed->authority.route_generation, 23);
}

TEST(JsonProtocolTest, RejectsUnknownModeReasonAndMalformedCapability) {
  Json::Value root = AuthorityBase(kModeStateType);
  root["mode"] = kControlMode;
  root["inputEpoch"] = 1;
  root["reason"] = "worker_decided";
  EXPECT_FALSE(ParseServiceSignal(root, kNowMs).has_value());

  root["reason"] = "user_selected";
  ASSERT_TRUE(ParseServiceSignal(root, kNowMs).has_value());
  root["capability"] = "too-short";
  EXPECT_FALSE(ParseServiceSignal(root, kNowMs).has_value());
}

TEST(JsonProtocolTest, StrictJsonParserRejectsTrailingContent) {
  Json::Value value;
  EXPECT_TRUE(ParseJson("{\"value\":1}", &value));
  EXPECT_FALSE(ParseJson("{\"value\":1} trailing", &value));
  EXPECT_FALSE(ParseJson("[]", &value));
}

TEST(JsonProtocolTest, WorkerMemoryCapSupports4kUmaIntegratedGpus) {
  EXPECT_EQ(kMaxWorkerMemoryBytes, 2ULL * 1024ULL * 1024ULL * 1024ULL);
}

TEST(JsonProtocolTest, SanitizeDiagTextRedactsSecretsAndBoundsLength) {
  const std::string raw =
      "Bearer secret-jwt-token-123\r\na=fingerprint:sha-256 DEADBEEF\n"
      "capability=abc123456789 credential=pw123 " +
      std::string(600, 'x');
  const std::string sanitized = SanitizeDiagText(raw, kMaxErrorDetailBytes);
  EXPECT_LE(sanitized.size(), kMaxErrorDetailBytes);
  EXPECT_EQ(sanitized.find('\n'), std::string::npos);
  EXPECT_EQ(sanitized.find('\r'), std::string::npos);
  EXPECT_EQ(sanitized.find("secret-jwt-token-123"), std::string::npos);
  EXPECT_EQ(sanitized.find("DEADBEEF"), std::string::npos);
  EXPECT_EQ(sanitized.find("abc123456789"), std::string::npos);
  EXPECT_EQ(sanitized.find("pw123"), std::string::npos);
}

TEST(JsonProtocolTest, TerminalEnvelopeIncludesSanitizedDetailAndWorkerDiagEnvelopeFormats) {
  Authority authority;
  authority.request_id = "req-diag";
  authority.session_id = "sess-diag";
  authority.daemon_generation = 3;
  authority.route_generation = 9;
  const Json::Value terminal = TerminalEnvelope(
      authority, "peer_failed",
      "subReason=media_stalled;Bearer secret-abc\nnext");
  EXPECT_EQ(terminal["type"].asString(), kTerminalType);
  EXPECT_EQ(terminal["reason"].asString(), "peer_failed");
  ASSERT_TRUE(terminal.isMember("detail"));
  EXPECT_EQ(terminal["detail"].asString().find("secret-abc"), std::string::npos);
  EXPECT_EQ(terminal["detail"].asString().find('\n'), std::string::npos);

  Json::Value extra(Json::objectValue);
  extra["state"] = "failed";
  extra["capability"] = "should-not-leak";
  const Json::Value diag =
      WorkerDiagEnvelope(authority, "peer_connection_state", "failed", extra);
  EXPECT_EQ(diag["type"].asString(), kWorkerDiagType);
  EXPECT_EQ(diag["event"].asString(), "peer_connection_state");
  EXPECT_EQ(diag["state"].asString(), "failed");
  EXPECT_FALSE(diag.isMember("capability"));
}

TEST(JsonProtocolTest, AcceptsRelayBitrateCapUpToMaxViewerBitrateBps) {
  const auto parse_cap = [](int64_t cap) {
    Json::Value root = AuthorityBase(kPrepareType);
    root["expiresAt"] = Json::Int64(kNowMs + 60'000);
    root["leaseExpiresAt"] = Json::Int64(kNowMs + 30'000);
    root["daemonGeneration"] = 7;
    root["mode"] = kViewMode;
    root["inputEpoch"] = 0;
    root["relayBitrateCapBps"] = Json::Int64(cap);
    Json::Value ice(Json::arrayValue);
    ice.append("stun:stun.example.test:3478");
    root["iceServers"] = ice;
    return ParseServiceSignal(root, kNowMs);
  };

  for (const int64_t valid : {350'000LL, 15'000'000LL, 30'000'000LL, 80'000'000LL}) {
    const auto parsed = parse_cap(valid);
    ASSERT_TRUE(parsed.has_value()) << valid;
    EXPECT_EQ(parsed->authority.relay_bitrate_cap_bps, static_cast<uint32_t>(valid));
  }
  for (const int64_t invalid : {0LL, 349'999LL, 80'000'001LL}) {
    EXPECT_FALSE(parse_cap(invalid).has_value()) << invalid;
  }
}

}  // namespace
}  // namespace imcodes::rd
