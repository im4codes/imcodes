import SwiftUI
import WatchKit

private enum VoiceSwipeIntent {
    case none
    case cancel
    case send
    case edit
}

struct SessionDetailView: View {
    @EnvironmentObject private var sessionManager: WatchSessionManager
    @StateObject private var voiceManager = WatchVoiceInputManager.shared
    let route: WatchRoute

    @StateObject private var ttsPlayer = WatchTtsPlayer()
    @State private var draft = ""
    @State private var isSending = false
    @State private var statusMessage: String?
    @State private var voiceBaseDraft = ""
    @State private var voiceSessionActive = false
    @State private var isHoldingVoice = false
    @State private var voiceSwipeIntent: VoiceSwipeIntent = .none
    @State private var autoSendAfterVoice = false
    @State private var hasScrolledInitialLoad = false
    @State private var prevItemCount = 0
    @State private var prevLastItemId: String?
    @State private var isAtBottom = true
    @State private var unreadCount = 0
    @State private var scrollProxy: ScrollViewProxy?
    @State private var expandedMessage: WatchConversationItem?

    private let quickReplies = ["Yes", "Continue", "Fix"]
    private let voiceSwipeThreshold: CGFloat = 28

    var body: some View {
        ScrollViewReader { proxy in
            List {
                header
                    .listRowInsets(EdgeInsets(top: 2, leading: 4, bottom: 4, trailing: 4))
                    .listRowBackground(Color.clear)

                chatSection

                // Bottom sentinel — tracks whether user is near the bottom
                Color.clear
                    .frame(height: 1)
                    .id("chatEnd")
                    .onAppear {
                        if !isAtBottom { isAtBottom = true }
                        if unreadCount != 0 { unreadCount = 0 }
                    }
                    .onDisappear {
                        if isAtBottom { isAtBottom = false }
                    }
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)

                replyComposer
                    .id("replyField")
                    .listRowInsets(EdgeInsets(top: 6, leading: 4, bottom: 4, trailing: 4))
                    .listRowBackground(Color.clear)

                quickReplySection
                    .listRowInsets(EdgeInsets(top: 2, leading: 4, bottom: 4, trailing: 4))
                    .listRowBackground(Color.clear)

                if let statusMessage {
                    Text(statusMessage)
                        .font(.system(size: 9))
                        .foregroundStyle(statusMessage == "Sent" ? .green : .red)
                        .listRowInsets(EdgeInsets(top: 0, leading: 4, bottom: 4, trailing: 4))
                        .listRowBackground(Color.clear)
                }
            }
            .listStyle(.plain)
            .environment(\.defaultMinListRowHeight, 1)
            .onAppear {
                scrollProxy = proxy
                prevItemCount = historyState.items.count
                prevLastItemId = historyState.items.last?.id
                if historyState.loadedOnce {
                    hasScrolledInitialLoad = true
                }
                if historyState.items.count > 0 || historyState.loadedOnce {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) {
                        proxy.scrollTo("replyField", anchor: .bottom)
                    }
                }
            }
            .onChange(of: historyState.loadedOnce) { loaded in
                guard loaded, !hasScrolledInitialLoad else { return }
                hasScrolledInitialLoad = true
                prevItemCount = historyState.items.count
                prevLastItemId = historyState.items.last?.id
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) {
                    proxy.scrollTo("replyField", anchor: .bottom)
                }
            }
            .onChange(of: historyState.items.count) { newCount in
                let added = newCount - prevItemCount
                let currentLastId = historyState.items.last?.id
                let isTailChange = currentLastId != prevLastItemId
                prevItemCount = newCount
                prevLastItemId = currentLastId
                if !hasScrolledInitialLoad && historyState.loadedOnce {
                    hasScrolledInitialLoad = true
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) {
                        proxy.scrollTo("replyField", anchor: .bottom)
                    }
                } else if !historyState.isLoadingOlder && added > 0 && isTailChange {
                    if isAtBottom {
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
                            proxy.scrollTo("replyField", anchor: .bottom)
                        }
                    } else {
                        unreadCount += added
                        WKInterfaceDevice.current().play(.notification)
                    }
                }
            }
        }
        .navigationTitle(session?.title ?? route.title ?? "Session")
        .toolbar {
            ToolbarItem(placement: .confirmationAction) {
                HStack(spacing: 8) {
                    // Load older button
                    if historyState.hasMore && historyState.loadedOnce {
                        Button {
                            Task { await sessionManager.loadOlderHistory(for: route) }
                        } label: {
                            if historyState.isLoadingOlder {
                                ProgressView()
                                    .frame(width: 14, height: 14)
                            } else {
                                Image(systemName: "arrow.up")
                                    .font(.system(size: 11, weight: .semibold))
                                    .foregroundStyle(.white.opacity(0.7))
                            }
                        }
                        .disabled(historyState.isLoadingOlder)
                    }

                    // Scroll to bottom button
                    if !isAtBottom || unreadCount > 0 {
                        Button {
                            unreadCount = 0
                            scrollProxy?.scrollTo("replyField", anchor: .bottom)
                        } label: {
                            ZStack(alignment: .topTrailing) {
                                Image(systemName: "arrow.down")
                                    .font(.system(size: 11, weight: .semibold))
                                    .foregroundStyle(.white.opacity(0.85))

                                if unreadCount > 0 {
                                    Text("\(unreadCount)")
                                        .font(.system(size: 7, weight: .bold))
                                        .foregroundStyle(.white)
                                        .padding(.horizontal, 2)
                                        .background(Color.red)
                                        .clipShape(Capsule())
                                        .offset(x: 8, y: -4)
                                }
                            }
                        }
                    }
                }
            }
        }
        .task {
            await sessionManager.loadHistoryIfNeeded(for: route)
            // Chat view active → poll more aggressively so a sent message
            // reconciles with the real echo fast instead of sitting in the
            // optimistic "sending" state for 12+ seconds.
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(6))
                guard !Task.isCancelled else { break }
                await sessionManager.loadHistoryIfNeeded(for: route)
            }
        }
        .sheet(item: $expandedMessage) { item in
            WatchFullTextSheet(
                item: item,
                isPlayingTTS: ttsPlayer.playingMessageId == item.id,
                isLoadingTTS: ttsPlayer.isLoading && ttsPlayer.playingMessageId == item.id,
                onToggleTTS: { toggleTTS(for: item) }
            )
        }
        .onChange(of: route) { _ in
            expandedMessage = nil
            ttsPlayer.stop()
            cancelHoldVoiceInput(restoreDraft: isHoldingVoice)
            hasScrolledInitialLoad = false
            prevItemCount = historyState.items.count
            prevLastItemId = historyState.items.last?.id
            isAtBottom = true
            unreadCount = 0
            if historyState.loadedOnce {
                hasScrolledInitialLoad = true
            }
            if historyState.items.count > 0 || historyState.loadedOnce {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) {
                    scrollProxy?.scrollTo("replyField", anchor: .bottom)
                }
            }
        }
        .onDisappear {
            ttsPlayer.stop()
            cancelHoldVoiceInput(restoreDraft: isHoldingVoice)
            sessionManager.clearActiveRoute()
        }
        .onChange(of: voiceManager.state) { newState in
            if newState == .idle && isHoldingVoice {
                isHoldingVoice = false
                voiceSwipeIntent = .none
                voiceSessionActive = false
                autoSendAfterVoice = false
            }
        }
        .onChange(of: voiceManager.transcriptUpdate) { update in
            guard voiceSessionActive, let update else { return }
            let trimmed = update.text.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                draft = mergeVoiceDraft(base: voiceBaseDraft, dictated: trimmed)
            }
            if update.isFinal {
                voiceSessionActive = false
                if autoSendAfterVoice {
                    autoSendAfterVoice = false
                    if !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Task { await sendReply(text: draft) }
                    }
                }
            }
        }
        .onChange(of: voiceManager.errorMessage) { errorMessage in
            if let errorMessage, !errorMessage.isEmpty {
                autoSendAfterVoice = false
                voiceSessionActive = false
            }
        }
    }

    private var header: some View {
        HStack(spacing: 6) {
            Circle()
                .fill(stateColor)
                .frame(width: 8, height: 8)
            Text(session?.title ?? route.title ?? "Session")
                .font(.caption)
                .fontWeight(.medium)
            Text(session?.agentBadge ?? "")
                .font(.system(size: 9))
                .foregroundStyle(.secondary)
        }
    }

    @ViewBuilder
    private var chatSection: some View {
        if historyState.isLoading && historyState.items.isEmpty {
            ProgressView()
                .frame(maxWidth: .infinity, alignment: .center)
                .listRowInsets(EdgeInsets(top: 6, leading: 4, bottom: 6, trailing: 4))
                .listRowBackground(Color.clear)
        } else if historyState.items.isEmpty {
            Text("No messages yet")
                .font(.caption2)
                .foregroundStyle(.secondary)
                .listRowInsets(EdgeInsets(top: 4, leading: 4, bottom: 4, trailing: 4))
                .listRowBackground(Color.clear)
        } else {
            ForEach(historyState.items) { item in
                let isPlayingItem = ttsPlayer.playingMessageId == item.id
                let isLoadingItem = isPlayingItem && ttsPlayer.isLoading
                WatchChatMessageRow(
                    item: item,
                    isPlayingTTS: isPlayingItem,
                    isLoadingTTS: isLoadingItem,
                    onToggleTTS: { toggleTTS(for: item) },
                    onShowFullText: { expandedMessage = item }
                )
                .equatable()
                .listRowInsets(EdgeInsets(top: 3, leading: 4, bottom: 3, trailing: 4))
                .listRowBackground(Color.clear)
            }
        }

        if let error = historyState.errorMessage, !error.isEmpty {
            Text(error)
                .font(.system(size: 9))
                .foregroundStyle(.red)
                .listRowInsets(EdgeInsets(top: 2, leading: 4, bottom: 2, trailing: 4))
                .listRowBackground(Color.clear)
        }
    }

    private var quickReplySection: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Quick replies")
                .font(.system(size: 9))
                .foregroundStyle(.secondary)

            HStack(spacing: 6) {
                ForEach(quickReplies, id: \.self) { reply in
                    Button {
                        Task { await sendReply(text: reply) }
                    } label: {
                        Text(reply)
                            .font(.system(size: 10, weight: .medium))
                            .padding(.horizontal, 8)
                            .padding(.vertical, 5)
                            .background(Capsule().fill(Color.white.opacity(0.16)))
                            .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(!canSend || isSending)
                }
            }
        }
    }

    private var replyComposer: some View {
        VStack(alignment: .leading, spacing: 8) {
            if draft.isEmpty {
                TextField("Reply…", text: $draft)
                    .font(.caption2)
            } else {
                HStack(alignment: .top, spacing: 4) {
                    Text(draft)
                        .font(.caption2)
                        .foregroundStyle(.primary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .fixedSize(horizontal: false, vertical: true)

                    Button {
                        if voiceManager.isRecording || voiceManager.state == .transcribing || isHoldingVoice {
                            cancelHoldVoiceInput(restoreDraft: false)
                        }
                        voiceSessionActive = false
                        voiceBaseDraft = ""
                        draft = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Clear draft")
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 6)
                .background(Color.white.opacity(0.12), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }

            holdToTalkControl

            HStack(spacing: 8) {
                let isSendDisabled = !canSend || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isSending
                Button {
                    if voiceManager.isRecording || voiceManager.state == .transcribing || isHoldingVoice {
                        cancelHoldVoiceInput(restoreDraft: false)
                    }
                    Task { await sendReply(text: draft) }
                } label: {
                    Text(isSending ? "…" : "Send")
                        .font(.caption2)
                        .fontWeight(.medium)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(Capsule().fill(isSendDisabled ? Color.white.opacity(0.08) : Color.accentColor.opacity(0.28)))
                        .foregroundStyle(isSendDisabled ? Color.secondary : Color.accentColor)
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .disabled(isSendDisabled)

                Spacer()

                Button {
                    sessionManager.openOnPhone(route: route)
                } label: {
                    Image(systemName: "iphone.and.arrow.right.outward")
                        .font(.caption2)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .background(Capsule().fill(Color.white.opacity(0.12)))
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Open on iPhone")
            }

            if let voiceStatus = voiceManager.statusMessage, !voiceStatus.isEmpty {
                Text(voiceStatus)
                    .font(.system(size: 9))
                    .foregroundStyle(.secondary)
            }
            if let voiceError = voiceManager.errorMessage, !voiceError.isEmpty {
                Text(voiceError)
                    .font(.system(size: 9))
                    .foregroundStyle(.red)
            }
        }
    }

    private var holdToTalkControl: some View {
        let isTranscribing = !isHoldingVoice && voiceManager.state == .transcribing
        let isActiveHold = isHoldingVoice && voiceManager.isRecording
        let isGestureDisabled = isSending || isTranscribing

        let iconName: String = {
            guard isActiveHold else { return "mic.fill" }
            switch voiceSwipeIntent {
            case .cancel: return "xmark.circle.fill"
            case .send: return "paperplane.fill"
            case .edit: return "pencil"
            case .none: return "waveform"
            }
        }()
        let labelText: String = {
            if isTranscribing { return "Transcribing…" }
            guard isActiveHold else { return "Hold to Talk" }
            switch voiceSwipeIntent {
            case .cancel: return "Cancel"
            case .send: return "Send"
            case .edit: return "Edit"
            case .none: return "←Cancel  ↑Send  →Edit"
            }
        }()
        let fillColor: Color = {
            if isActiveHold {
                switch voiceSwipeIntent {
                case .cancel: return Color.red.opacity(0.85)
                case .send: return Color.green.opacity(0.85)
                case .edit: return Color.blue.opacity(0.85)
                case .none: return Color.orange.opacity(0.85)
                }
            }
            if isTranscribing { return Color.gray.opacity(0.22) }
            return Color.accentColor.opacity(0.22)
        }()
        let foregroundColor: Color = {
            if isActiveHold { return .white }
            if isGestureDisabled { return .secondary }
            return .accentColor
        }()

        return HStack(spacing: 5) {
            if isTranscribing {
                ProgressView()
                    .progressViewStyle(.circular)
                    .scaleEffect(0.55)
                    .frame(width: 14, height: 14)
            } else {
                VoiceRecordingPulseIcon(
                    systemName: iconName,
                    shouldPulse: isActiveHold && voiceSwipeIntent == .none
                )
            }
            Text(labelText)
                .font(.system(size: 11, weight: .medium))
                .lineLimit(1)
                .minimumScaleFactor(0.7)
        }
        .foregroundStyle(foregroundColor)
        .frame(maxWidth: .infinity, minHeight: 30)
        .padding(.horizontal, 8)
        .background(Capsule().fill(fillColor))
        .contentShape(Capsule())
        .opacity(isSending ? 0.5 : 1.0)
        .disabled(isGestureDisabled)
        .highPriorityGesture(
            DragGesture(minimumDistance: 0, coordinateSpace: .global)
                .onChanged { value in
                    handleVoiceDragChanged(value)
                }
                .onEnded { value in
                    handleVoiceDragEnded(value)
                }
        )
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(labelText)
        .accessibilityHint("Press and hold to record. Swipe left to cancel, up to send, or right to edit.")
    }

    private func swipeIntent(for translation: CGSize) -> VoiceSwipeIntent {
        let dx = translation.width
        let dy = translation.height
        if dx < -voiceSwipeThreshold && abs(dx) >= abs(dy) {
            return .cancel
        }
        if dy < -voiceSwipeThreshold && abs(dy) > abs(dx) {
            return .send
        }
        if dx > voiceSwipeThreshold && abs(dx) >= abs(dy) {
            return .edit
        }
        return .none
    }

    private func handleVoiceDragChanged(_ value: DragGesture.Value) {
        if !isHoldingVoice {
            guard !isSending, voiceManager.state == .idle else { return }
            autoSendAfterVoice = false
            voiceBaseDraft = draft
            voiceSessionActive = true
            voiceManager.startRecording()
            guard voiceManager.isRecording else {
                voiceSessionActive = false
                return
            }
            isHoldingVoice = true
            voiceSwipeIntent = .none
        }

        let nextIntent = swipeIntent(for: value.translation)
        if nextIntent != voiceSwipeIntent {
            voiceSwipeIntent = nextIntent
            switch nextIntent {
            case .cancel:
                WKInterfaceDevice.current().play(.directionDown)
            case .send:
                WKInterfaceDevice.current().play(.directionUp)
            case .edit, .none:
                WKInterfaceDevice.current().play(.click)
            }
        }
    }

    private func handleVoiceDragEnded(_ value: DragGesture.Value) {
        guard isHoldingVoice else { return }
        let finalIntent = voiceSwipeIntent != .none ? voiceSwipeIntent : swipeIntent(for: value.translation)
        isHoldingVoice = false
        voiceSwipeIntent = .none

        switch finalIntent {
        case .cancel:
            autoSendAfterVoice = false
            voiceSessionActive = false
            voiceManager.cancelIfRecording()
            draft = voiceBaseDraft
            WKInterfaceDevice.current().play(.failure)
        case .send:
            autoSendAfterVoice = true
            voiceManager.stopRecording()
            if voiceManager.state == .idle {
                voiceSessionActive = false
                autoSendAfterVoice = false
                if !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    Task { await sendReply(text: draft) }
                }
            }
        case .edit, .none:
            autoSendAfterVoice = false
            voiceManager.stopRecording()
            if voiceManager.state == .idle {
                voiceSessionActive = false
            }
        }
    }

    private func cancelHoldVoiceInput(restoreDraft: Bool) {
        isHoldingVoice = false
        voiceSwipeIntent = .none
        autoSendAfterVoice = false
        if voiceManager.isRecording || voiceManager.state == .transcribing {
            voiceSessionActive = false
        }
        voiceManager.cancelIfRecording()
        if restoreDraft {
            draft = voiceBaseDraft
        }
    }

    private func mergeVoiceDraft(base: String, dictated: String) -> String {
        guard !base.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return dictated
        }
        if base.hasSuffix(" ") || base.hasSuffix("\n") {
            return base + dictated
        }
        return base + " " + dictated
    }

    private var canSend: Bool {
        sessionManager.canSend(to: route)
    }

    private var session: WatchSessionRow? {
        sessionManager.session(for: route)
    }

    private var historyState: WatchHistoryViewState {
        sessionManager.historyState(for: route)
    }

    private func toggleTTS(for item: WatchConversationItem) {
        if ttsPlayer.playingMessageId == item.id {
            ttsPlayer.stop()
        } else {
            ttsPlayer.play(
                messageId: item.id,
                text: item.text,
                baseUrl: sessionManager.currentBaseUrl(for: route.serverId),
                apiKey: sessionManager.currentApiKey()
            )
        }
    }

    private var stateColor: Color {
        guard let session else { return .gray }
        switch session.state {
        case .working: return .yellow
        case .idle: return .green
        case .error: return .red
        case .stopped: return .gray
        }
    }

    private func sendReply(text rawText: String) async {
        guard !isSending else { return }
        guard let apiKey = sessionManager.currentApiKey(),
              let baseURL = sessionManager.currentBaseUrl(for: route.serverId),
              let session else {
            statusMessage = "Not ready"
            return
        }

        let text = rawText
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }

        isSending = true
        defer { isSending = false }

        // Inject an optimistic user bubble immediately so the watch screen
        // shows the message before the HTTP round-trip completes. The real
        // echo from the next 6s history poll replaces it by commandId.
        let commandId = UUID().uuidString
        let sendRoute = route
        sessionManager.appendOptimisticSend(for: sendRoute, text: text, commandId: commandId)

        do {
            let client = WatchRestClient()
            let result = try await client.sendReply(
                baseUrl: baseURL,
                serverId: route.serverId,
                sessionName: session.sessionName,
                text: text,
                apiKey: apiKey,
                commandId: commandId
            )
            switch result {
            case .accepted:
                draft = ""
                WKInterfaceDevice.current().play(.success)
                statusMessage = "Sent"
                // Speed up reconciliation: pull fresh history right away
                // instead of waiting for the 6s tick.
                Task { await sessionManager.loadHistoryIfNeeded(for: sendRoute) }
            case .authExpired:
                WKInterfaceDevice.current().play(.failure)
                statusMessage = "Auth expired"
                sessionManager.markOptimisticSendFailed(for: sendRoute, commandId: commandId, reason: "Auth expired")
            case .agentUnavailable:
                WKInterfaceDevice.current().play(.failure)
                statusMessage = "Agent offline"
                sessionManager.markOptimisticSendFailed(for: sendRoute, commandId: commandId, reason: "Agent offline")
            }
        } catch {
            WKInterfaceDevice.current().play(.failure)
            statusMessage = "Network error"
            sessionManager.markOptimisticSendFailed(for: sendRoute, commandId: commandId, reason: "Network error")
        }
    }
}

private struct WatchChatMessageRow: View, Equatable {
    let item: WatchConversationItem
    let isPlayingTTS: Bool
    let isLoadingTTS: Bool
    let onToggleTTS: () -> Void
    let onShowFullText: () -> Void

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.item == rhs.item
            && lhs.isPlayingTTS == rhs.isPlayingTTS
            && lhs.isLoadingTTS == rhs.isLoadingTTS
    }

    var body: some View {
        let preview = item.timelinePreview()
        let hasSpeechText = !item.isUser && !item.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty

        HStack {
            if item.isUser { Spacer(minLength: 20) }
            VStack(alignment: item.isUser ? .trailing : .leading, spacing: 3) {
                bubbleBody(previewText: preview.text)

                if item.isPending {
                    HStack(spacing: 3) {
                        ProgressView()
                            .progressViewStyle(.circular)
                            .scaleEffect(0.45)
                            .frame(width: 10, height: 10)
                        Text("Sending")
                            .font(.system(size: 8))
                            .foregroundStyle(.secondary)
                    }
                } else if item.isFailed {
                    HStack(spacing: 3) {
                        Text("!")
                            .font(.system(size: 9, weight: .bold))
                            .foregroundStyle(.white)
                            .frame(width: 10, height: 10)
                            .background(Circle().fill(Color.red))
                        Text(item.failureReason ?? "Failed — tap Send to retry")
                            .font(.system(size: 8))
                            .foregroundStyle(.red)
                    }
                }

                if preview.isTruncated || (!item.isPending && !item.isFailed && hasSpeechText) {
                    HStack(spacing: 8) {
                        if preview.isTruncated {
                            Button {
                                onShowFullText()
                            } label: {
                                Text("More (\(preview.totalCharacters))")
                                    .font(.system(size: 8, weight: .medium))
                                    .foregroundStyle(.cyan)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(Capsule().fill(Color.cyan.opacity(0.14)))
                                    .contentShape(Capsule())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Show full message")
                        }

                        if !item.isPending && !item.isFailed && hasSpeechText {
                            Button {
                                onToggleTTS()
                            } label: {
                                HStack(spacing: 3) {
                                    if isLoadingTTS {
                                        ProgressView()
                                            .progressViewStyle(.circular)
                                            .scaleEffect(0.45)
                                            .frame(width: 10, height: 10)
                                    } else {
                                        Image(systemName: isPlayingTTS ? "stop.fill" : "speaker.wave.2")
                                            .font(.system(size: 9))
                                    }
                                    Text(isPlayingTTS ? "Stop" : "Listen")
                                        .font(.system(size: 8))
                                }
                                .foregroundStyle(isPlayingTTS ? .cyan : .secondary)
                                .padding(.vertical, 2)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(isPlayingTTS ? "Stop" : "Listen")
                        }
                    }
                }
            }
            if !item.isUser { Spacer(minLength: 20) }
        }
    }

    @ViewBuilder
    private func bubbleBody(previewText: String) -> some View {
        let base = Text(previewText)
            .font(.system(size: 12))
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .foregroundStyle(bubbleForeground)
            .background(bubbleBackground)
            .opacity(item.isPending ? 0.65 : 1.0)
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))

        if item.isFailed {
            base.overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(Color.red.opacity(0.85), lineWidth: 1)
            )
        } else {
            base
        }
    }

    private var bubbleBackground: Color {
        if !item.isUser { return Color.gray.opacity(0.22) }
        if item.isFailed { return Color.red.opacity(0.28) }
        if item.isPending { return Color.green.opacity(0.45) }
        return Color.green
    }

    private var bubbleForeground: Color {
        if !item.isUser { return Color.primary }
        return Color.white
    }
}

private struct WatchFullTextSheet: View {
    @Environment(\.dismiss) private var dismiss
    let item: WatchConversationItem
    let isPlayingTTS: Bool
    let isLoadingTTS: Bool
    let onToggleTTS: () -> Void
    private let chunks: [String]
    private let hasSpeechText: Bool
    private let totalCharacters: Int

    init(
        item: WatchConversationItem,
        isPlayingTTS: Bool,
        isLoadingTTS: Bool,
        onToggleTTS: @escaping () -> Void
    ) {
        self.item = item
        self.isPlayingTTS = isPlayingTTS
        self.isLoadingTTS = isLoadingTTS
        self.onToggleTTS = onToggleTTS
        self.chunks = item.fullTextChunks
        self.hasSpeechText = !item.isUser && !item.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        self.totalCharacters = item.text.count
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 6) {
                        Text(item.isUser ? "You" : "Agent")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(.secondary)
                        Text("\(totalCharacters) chars")
                            .font(.system(size: 9))
                            .foregroundStyle(.secondary)
                        Spacer()
                        if hasSpeechText {
                            Button {
                                onToggleTTS()
                            } label: {
                                HStack(spacing: 3) {
                                    if isLoadingTTS {
                                        ProgressView()
                                            .progressViewStyle(.circular)
                                            .scaleEffect(0.45)
                                            .frame(width: 10, height: 10)
                                    } else {
                                        Image(systemName: isPlayingTTS ? "stop.fill" : "speaker.wave.2")
                                            .font(.system(size: 9))
                                    }
                                    Text(isPlayingTTS ? "Stop" : "Listen")
                                        .font(.system(size: 9))
                                }
                                .foregroundStyle(isPlayingTTS ? .cyan : .secondary)
                            }
                            .buttonStyle(.plain)
                        }
                    }

                    ForEach(Array(chunks.enumerated()), id: \.offset) { _, chunk in
                        Text(chunk)
                            .font(.system(size: 12))
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                .padding(.horizontal, 6)
                .padding(.vertical, 4)
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done") {
                        dismiss()
                    }
                    .font(.caption2)
                }
            }
        }
    }
}

private struct VoiceRecordingPulseIcon: View {
    let systemName: String
    let shouldPulse: Bool
    @State private var pulsing = false

    var body: some View {
        Image(systemName: systemName)
            .font(.system(size: 11, weight: .semibold))
            .opacity(shouldPulse ? (pulsing ? 0.55 : 1.0) : 1.0)
            .onAppear { syncPulse(shouldPulse) }
            .onChange(of: shouldPulse) { syncPulse($0) }
    }

    private func syncPulse(_ active: Bool) {
        if active {
            withAnimation(.easeInOut(duration: 0.6).repeatForever(autoreverses: true)) {
                pulsing = true
            }
        } else {
            withAnimation(nil) {
                pulsing = false
            }
        }
    }
}
