use super::*;

impl NativeElementSnapshotStore {
    pub(super) fn normalize_bundle_id(id: &str) -> String {
        id.trim().to_ascii_lowercase()
    }

    pub(super) fn normalize_display_name(app: &str) -> String {
        let trimmed = app.trim().to_ascii_lowercase();
        strip_app_suffix_ascii_ci(&trimmed).to_string()
    }

    pub(super) fn looks_like_bundle_id(norm_full: &str) -> bool {
        if norm_full.is_empty()
            || !norm_full.contains('.')
            || norm_full.chars().any(char::is_whitespace)
            || norm_full.ends_with(".exe")
        {
            return false;
        }
        // Treat reverse-DNS multi-segment identifiers (e.g. `org.example.editor.app` with >= 2 dots)
        // as canonical bundle IDs, while `Finder.app` (single dot ending in `.app`) stays a package/display name.
        !norm_full.ends_with(".app") || norm_full.matches('.').count() >= 2
    }

    pub(super) fn is_known_bundle_id(&self, owner_key: &str, norm_full: &str) -> bool {
        self.latest_tree_source
            .contains_key(&(owner_key.to_string(), AppIdentityKey::Bundle(norm_full.to_string())))
            || self
                .display_to_bundles
                .iter()
                .any(|((o, _), set)| o == owner_key && set.contains(norm_full))
            || self
                .by_id
                .values()
                .any(|s| s.owner_key == owner_key && s.bundle_id.as_deref() == Some(norm_full))
    }

    pub(super) fn classify_identities(
        display_name: Option<&str>,
        bundle_id: Option<&str>,
        req_app: Option<&str>,
    ) -> (Option<String>, Option<String>, Option<String>) {
        let mut norm_name: Option<String> = None;
        let mut norm_bid = bundle_id
            .map(Self::normalize_bundle_id)
            .filter(|s| !s.is_empty());
        let norm_req = req_app
            .map(Self::normalize_display_name)
            .filter(|s| !s.is_empty());

        if let Some(dn_full) = display_name
            .map(Self::normalize_bundle_id)
            .filter(|s| !s.is_empty())
        {
            if Self::looks_like_bundle_id(&dn_full) {
                if norm_bid.is_none() {
                    norm_bid = Some(dn_full);
                }
            } else {
                norm_name = Some(Self::normalize_display_name(&dn_full));
            }
        }
        if let Some(rq_full) = req_app
            .map(Self::normalize_bundle_id)
            .filter(|s| !s.is_empty())
        {
            if Self::looks_like_bundle_id(&rq_full) {
                if norm_bid.is_none() {
                    norm_bid = Some(rq_full);
                }
            } else if norm_name.is_none() {
                norm_name = Some(Self::normalize_display_name(&rq_full));
            }
        }
        (norm_name, norm_bid, norm_req)
    }

    pub(super) fn record_display_bundle_pair(
        &mut self,
        owner_key: &str,
        norm_name: Option<&str>,
        norm_bid: Option<&str>,
    ) {
        if let (Some(n), Some(b)) = (norm_name, norm_bid) {
            self.display_to_bundles
                .entry((owner_key.to_string(), n.to_string()))
                .or_default()
                .insert(b.to_string());
        }
    }

    pub(super) fn unique_bundle_for_display_name(&self, owner_key: &str, norm_name: &str) -> Option<&str> {
        let set = self
            .display_to_bundles
            .get(&(owner_key.to_string(), norm_name.to_string()))?;
        if set.len() == 1 {
            set.iter().next().map(String::as_str)
        } else {
            None
        }
    }

    pub(super) fn unique_display_for_bundle_id(&self, owner_key: &str, norm_bid: &str) -> Option<String> {
        self.display_to_bundles.iter().find_map(|((o, n), set)| {
            (o == owner_key && set.len() == 1 && set.contains(norm_bid)).then(|| n.clone())
        })
    }

    pub(super) fn alloc_generation(&mut self) -> u64 {
        self.next_generation = self.next_generation.saturating_add(1);
        self.next_generation
    }

    pub(super) fn owner_has_active_native_source(&self, owner_key: &str) -> bool {
        matches!(
            self.last_owner_source.get(owner_key),
            Some(LatestIndexedTreeSource::Native(_))
        ) || self
            .latest_tree_source
            .iter()
            .any(|((o, _), src)| o == owner_key && matches!(src, LatestIndexedTreeSource::Native(_)))
    }

    pub(super) fn mark_ocu_identity(
        &mut self,
        owner_key: &str,
        req_app: Option<&str>,
        display_name: Option<&str>,
        bundle_id: Option<&str>,
    ) {
        let (norm_name, norm_bid, _) = Self::classify_identities(display_name, bundle_id, req_app);
        self.record_display_bundle_pair(owner_key, norm_name.as_deref(), norm_bid.as_deref());

        let mut marked_any = false;
        if let Some(ref b) = norm_bid {
            self.latest_tree_source.insert(
                (owner_key.to_string(), AppIdentityKey::Bundle(b.clone())),
                LatestIndexedTreeSource::OcuMcp,
            );
            marked_any = true;
            if norm_name.is_none() {
                if let Some(unique_n) = self.unique_display_for_bundle_id(owner_key, b) {
                    self.latest_tree_source.insert(
                        (owner_key.to_string(), AppIdentityKey::DisplayName(unique_n)),
                        LatestIndexedTreeSource::OcuMcp,
                    );
                }
            }
        }
        if let Some(ref n) = norm_name {
            let collides = self
                .display_to_bundles
                .get(&(owner_key.to_string(), n.clone()))
                .is_some_and(|s| s.len() > 1);
            if !collides || norm_bid.is_none() {
                self.latest_tree_source.insert(
                    (owner_key.to_string(), AppIdentityKey::DisplayName(n.clone())),
                    LatestIndexedTreeSource::OcuMcp,
                );
            }
            marked_any = true;
            if norm_bid.is_none() {
                if let Some(unique_b) = self
                    .unique_bundle_for_display_name(owner_key, n)
                    .map(str::to_string)
                {
                    self.latest_tree_source.insert(
                        (owner_key.to_string(), AppIdentityKey::Bundle(unique_b)),
                        LatestIndexedTreeSource::OcuMcp,
                    );
                }
            }
        }
        if marked_any || !self.owner_has_active_native_source(owner_key) {
            self.last_owner_source
                .insert(owner_key.to_string(), LatestIndexedTreeSource::OcuMcp);
        }
    }

    pub(super) fn insert_native_snapshot(
        &mut self,
        owner_key: &str,
        display_name: Option<&str>,
        bundle_id: Option<&str>,
        req_app: Option<&str>,
        helper_instance_id: u64,
        kind: ElementTreeSnapshot,
    ) -> String {
        self.next_snapshot_seq = self.next_snapshot_seq.saturating_add(1);
        let snapshot_id = format!("native_{}_{}", helper_instance_id, self.next_snapshot_seq);
        let (norm_name, norm_bid, norm_req) =
            Self::classify_identities(display_name, bundle_id, req_app);
        self.record_display_bundle_pair(owner_key, norm_name.as_deref(), norm_bid.as_deref());

        if self.by_id.len() >= MAX_STORED_ELEMENT_SNAPSHOTS {
            if let Some(old) = self.id_order.pop_front() {
                self.by_id.remove(&old);
            }
        }
        self.id_order.push_back(snapshot_id.clone());
        let src = LatestIndexedTreeSource::Native(snapshot_id.clone());
        if let Some(ref b) = norm_bid {
            self.latest_tree_source.insert(
                (owner_key.to_string(), AppIdentityKey::Bundle(b.clone())),
                src.clone(),
            );
            if norm_name.is_none() {
                if let Some(unique_n) = self.unique_display_for_bundle_id(owner_key, b) {
                    self.latest_tree_source.insert(
                        (owner_key.to_string(), AppIdentityKey::DisplayName(unique_n)),
                        src.clone(),
                    );
                }
            }
        }
        if let Some(ref n) = norm_name {
            self.latest_tree_source.insert(
                (owner_key.to_string(), AppIdentityKey::DisplayName(n.clone())),
                src.clone(),
            );
            if norm_bid.is_none() {
                if let Some(unique_b) = self
                    .unique_bundle_for_display_name(owner_key, n)
                    .map(str::to_string)
                {
                    self.latest_tree_source.insert(
                        (owner_key.to_string(), AppIdentityKey::Bundle(unique_b)),
                        src.clone(),
                    );
                }
            }
        }
        self.last_owner_source.insert(owner_key.to_string(), src);
        self.by_id.insert(
            snapshot_id.clone(),
            StoredElementSnapshot {
                owner_key: owner_key.to_string(),
                display_name: norm_name,
                bundle_id: norm_bid,
                req_app_norm: norm_req,
                helper_instance_id,
                kind,
            },
        );
        snapshot_id
    }

    pub(super) fn unpinned_element_index_rejection(
        &self,
        owner_key: &str,
        app: Option<&str>,
    ) -> Option<String> {
        let reject_msg = || {
            "element_index_requires_snapshot_id: an indexed observation returned a native snapshot and this call cannot be uniquely attributed to a confirmed OCU read; pass the Snapshot ID emitted with the original tree observation, or re-read via accessibility_tree / get_app_state(includeImage=true)".to_string()
        };
        if let Some(a) = app.map(str::trim).filter(|s| !s.is_empty()) {
            let norm_full = Self::normalize_bundle_id(a);
            if Self::looks_like_bundle_id(&norm_full) || self.is_known_bundle_id(owner_key, &norm_full)
            {
                match self
                    .latest_tree_source
                    .get(&(owner_key.to_string(), AppIdentityKey::Bundle(norm_full.clone())))
                {
                    Some(LatestIndexedTreeSource::Native(_)) => return Some(reject_msg()),
                    Some(LatestIndexedTreeSource::OcuMcp) => return None,
                    None => {
                        if let Some(unique_n) =
                            self.unique_display_for_bundle_id(owner_key, &norm_full)
                        {
                            match self.latest_tree_source.get(&(
                                owner_key.to_string(),
                                AppIdentityKey::DisplayName(unique_n),
                            )) {
                                Some(LatestIndexedTreeSource::Native(_)) => {
                                    return Some(reject_msg())
                                }
                                Some(LatestIndexedTreeSource::OcuMcp) => return None,
                                None => {}
                            }
                        }
                        if self.owner_has_active_native_source(owner_key) {
                            return Some(reject_msg());
                        }
                        return None;
                    }
                }
            }
            let norm = Self::normalize_display_name(a);
            if let Some(bundles) = self
                .display_to_bundles
                .get(&(owner_key.to_string(), norm.clone()))
            {
                if bundles.len() > 1 {
                    if bundles.iter().any(|b| {
                        matches!(
                            self.latest_tree_source
                                .get(&(owner_key.to_string(), AppIdentityKey::Bundle(b.clone()))),
                            Some(LatestIndexedTreeSource::Native(_))
                        )
                    }) {
                        return Some(reject_msg());
                    }
                    if self.owner_has_active_native_source(owner_key) {
                        return Some(reject_msg());
                    }
                } else if let Some(sole_b) = bundles.iter().next() {
                    if matches!(
                        self.latest_tree_source
                            .get(&(owner_key.to_string(), AppIdentityKey::Bundle(sole_b.clone()))),
                        Some(LatestIndexedTreeSource::Native(_))
                    ) {
                        return Some(reject_msg());
                    }
                }
            }
            match self
                .latest_tree_source
                .get(&(owner_key.to_string(), AppIdentityKey::DisplayName(norm)))
            {
                Some(LatestIndexedTreeSource::Native(_)) => return Some(reject_msg()),
                Some(LatestIndexedTreeSource::OcuMcp) => return None,
                None => {
                    if self.owner_has_active_native_source(owner_key) {
                        return Some(reject_msg());
                    }
                    return None;
                }
            }
        }
        if self.owner_has_active_native_source(owner_key) {
            return Some(reject_msg());
        }
        None
    }

    pub(super) fn resolve_native_snapshot(
        &self,
        snapshot_id: &str,
        owner_key: &str,
        app: Option<&str>,
    ) -> Result<&StoredElementSnapshot, &'static str> {
        let Some(stored) = self.by_id.get(snapshot_id) else {
            return Err("element_index_stale:missing_snapshot");
        };
        if stored.owner_key != owner_key {
            return Err("element_index_stale:owner_mismatch");
        }
        if let Some(a) = app.map(str::trim).filter(|s| !s.is_empty()) {
            let norm_full = Self::normalize_bundle_id(a);
            if Self::looks_like_bundle_id(&norm_full) || self.is_known_bundle_id(owner_key, &norm_full)
            {
                if stored.bundle_id.as_deref() != Some(norm_full.as_str()) {
                    return Err("element_index_stale:app_mismatch");
                }
            } else {
                let norm = Self::normalize_display_name(a);
                let name_matches = stored.display_name.as_deref() == Some(norm.as_str())
                    || stored.req_app_norm.as_deref() == Some(norm.as_str());
                if !name_matches {
                    let via_unique_bid = self
                        .unique_bundle_for_display_name(owner_key, &norm)
                        .is_some_and(|b| stored.bundle_id.as_deref() == Some(b));
                    if !via_unique_bid {
                        return Err("element_index_stale:app_mismatch");
                    }
                }
            }
        }
        Ok(stored)
    }
}

pub(super) fn inject_snapshot_id_into_tree_text(text: &str, snapshot_id: &str) -> String {
    let mut lines: Vec<&str> = text.split('\n').collect();
    let mut insert_at = 0usize;
    for (idx, line) in lines.iter().enumerate() {
        if line.starts_with("App:") || line.starts_with("Window:") {
            insert_at = idx + 1;
        } else {
            break;
        }
    }
    let snap_line = format!("Snapshot: {snapshot_id}");
    let mut out = Vec::with_capacity(lines.len() + 1);
    for (idx, line) in lines.drain(..).enumerate() {
        if idx == insert_at {
            out.push(snap_line.as_str());
        }
        out.push(line);
    }
    if insert_at >= out.len() {
        out.push(snap_line.as_str());
    }
    out.join("\n")
}

#[cfg(target_os = "macos")]
pub(super) fn macos_process_start_time(pid: i64) -> Option<(u64, i64)> {
    if pid <= 0 {
        return None;
    }
    let mut pbsd: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    let rc = unsafe {
        libc::proc_pidinfo(
            pid as libc::c_int,
            libc::PROC_PIDTBSDINFO,
            0,
            (&mut pbsd as *mut libc::proc_bsdinfo).cast::<libc::c_void>(),
            size,
        )
    };
    if rc != size {
        return None;
    }
    Some((pbsd.pbi_start_tvsec as u64, pbsd.pbi_start_tvusec as i64))
}

#[cfg(target_os = "macos")]
pub(super) struct NativeAxTreeCapture {
    pub(super) app: String,
    pub(super) app_id: Option<String>,
    pub(super) pid: i64,
    pub(super) proc_path: Option<String>,
    pub(super) start_time: Option<(u64, i64)>,
    pub(super) window_title: Option<String>,
    pub(super) text: String,
    pub(super) truncated: bool,
    pub(super) elements: Vec<CachedMacosAxElement>,
}

#[cfg(any(target_os = "macos", test))]
#[derive(Debug)]
pub(super) enum NativeAxRunError {
    Fallback(String),
    Fatal { error: String, timed_out: bool, cancelled: bool },
}

#[cfg(any(target_os = "macos", test))]
pub(super) struct BfsTruncationOutcome<E> {
    pub(super) captured: Vec<E>,
    pub(super) node_lines: Vec<String>,
    pub(super) omitted_count: usize,
    pub(super) focused_idx: Option<usize>,
    pub(super) root_title: Option<String>,
}

#[cfg(any(target_os = "macos", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum AxWindowPriorityTier {
    ModalOrSheet = 0,
    Focused = 1,
    Main = 2,
    Other = 3,
}

#[cfg(any(target_os = "macos", test))]
#[derive(Debug, Clone)]
pub(super) struct AxWindowPriorityMeta {
    pub(super) from_sheets: bool,
    pub(super) is_modal: bool,
    pub(super) subrole: Option<String>,
    pub(super) role: Option<String>,
    pub(super) base_tier: AxWindowPriorityTier,
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn classify_ax_window_priority(meta: &AxWindowPriorityMeta) -> AxWindowPriorityTier {
    let subrole_is_modal = matches!(
        meta.subrole.as_deref(),
        Some("AXDialog" | "AXSheet" | "AXSystemDialog")
    );
    let role_is_modal = meta.role.as_deref().is_some_and(is_modal_ax_window_role);
    if meta.from_sheets || meta.is_modal || subrole_is_modal || role_is_modal {
        AxWindowPriorityTier::ModalOrSheet
    } else {
        meta.base_tier
    }
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn prioritize_ax_window_indices(items: &[AxWindowPriorityMeta]) -> Vec<usize> {
    let mut indices: Vec<usize> = (0..items.len()).collect();
    indices.sort_by_key(|&idx| (classify_ax_window_priority(&items[idx]), idx));
    indices
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn is_deferred_ax_menu_bar_role(role: &str) -> bool {
    matches!(role, "AXMenuBar" | "AXExtrasMenuBar")
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn should_skip_ax_menu_children(
    role: &str,
    frame: Option<(f64, f64, f64, f64)>,
    expanded: bool,
) -> bool {
    if !matches!(role, "AXMenu" | "AXMenuItem") || expanded {
        return false;
    }
    matches!(frame, Some((_, _, w, h)) if w <= 0.0 || h <= 0.0)
}

#[cfg(any(target_os = "macos", test))]
pub(super) struct AxBfsNodeOutput<E> {
    pub(super) is_focused: bool,
    pub(super) root_title: Option<String>,
    pub(super) line: String,
    pub(super) children: Vec<E>,
    pub(super) direct_omitted: usize,
    pub(super) defer_node: bool,
    pub(super) defer_children: bool,
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn run_ax_bfs_with_roots_and_deferral<E, FExpand, FFetch>(
    roots: Vec<E>,
    initial_deferred: Vec<E>,
    max_nodes: usize,
    max_depth: usize,
    max_budget_bytes: usize,
    already_expanded_other_windows: bool,
    mut expand_other_windows: FExpand,
    mut fetch_node: FFetch,
) -> Result<BfsTruncationOutcome<E>, NativeAxRunError>
where
    E: Clone,
    FExpand: FnMut(&mut VecDeque<(E, usize)>) -> Result<(), NativeAxRunError>,
    FFetch: FnMut(&E, usize, bool, usize, bool, bool) -> Result<Option<AxBfsNodeOutput<E>>, NativeAxRunError>,
{
    let mut queue: VecDeque<(E, usize)> = VecDeque::new();
    let mut pending_roots: VecDeque<E> = VecDeque::new();
    let mut deferred_queue: VecDeque<(E, usize)> = VecDeque::new();
    for (idx, r) in roots.into_iter().enumerate() {
        if idx == 0 {
            queue.push_back((r, 0));
        } else {
            pending_roots.push_back(r);
        }
    }
    for d in initial_deferred {
        deferred_queue.push_back((d, 0));
    }

    let mut captured: Vec<E> = Vec::new();
    let mut node_lines: Vec<String> = Vec::new();
    let mut total_line_bytes: usize = 0;
    let mut omitted_count: usize = 0;
    let mut focused_idx: Option<usize> = None;
    let mut root_title: Option<String> = None;
    let mut expanded_other_windows = already_expanded_other_windows;

    loop {
        if queue.is_empty() && !expanded_other_windows && captured.len() < max_nodes {
            expanded_other_windows = true;
            expand_other_windows(&mut queue)?;
        }
        let (el, depth, from_deferred) = if let Some((el, depth)) = queue.pop_front() {
            (el, depth, false)
        } else if captured.len() < max_nodes {
            if let Some(next_root) = pending_roots.pop_front() {
                (next_root, 0, false)
            } else if let Some((el, depth)) = deferred_queue.pop_front() {
                (el, depth, true)
            } else {
                break;
            }
        } else {
            omitted_count += pending_roots.len() + deferred_queue.len();
            break;
        };
        if captured.len() >= max_nodes {
            omitted_count += 1 + queue.len() + pending_roots.len() + deferred_queue.len();
            break;
        }

        let active_remaining = if from_deferred {
            deferred_queue.len()
        } else {
            queue.len()
        };
        let skip_children_enqueue =
            depth >= max_depth || (captured.len() + 1 + active_remaining) >= max_nodes;
        let has_more_primary = !queue.is_empty() || !pending_roots.is_empty();
        let Some(out) = fetch_node(
            &el,
            depth,
            skip_children_enqueue,
            captured.len(),
            from_deferred,
            has_more_primary,
        )?
        else {
            continue;
        };
        if out.defer_node && !from_deferred && has_more_primary {
            deferred_queue.push_back((el, depth));
            continue;
        }

        let line_bytes = out.line.len() + 1;
        if total_line_bytes + line_bytes > max_budget_bytes {
            omitted_count += 1 + queue.len() + pending_roots.len() + deferred_queue.len();
            break;
        }
        if out.is_focused && focused_idx.is_none() {
            focused_idx = Some(captured.len());
        }
        if root_title.is_none() && captured.is_empty() {
            root_title = out.root_title;
        }
        total_line_bytes += line_bytes;
        captured.push(el);
        node_lines.push(out.line);

        if skip_children_enqueue {
            omitted_count += out.direct_omitted;
        } else if !out.children.is_empty() {
            if out.defer_children || from_deferred {
                for child in out.children {
                    deferred_queue.push_back((child, depth + 1));
                }
            } else {
                for child in out.children {
                    queue.push_back((child, depth + 1));
                }
            }
        } else {
            omitted_count += out.direct_omitted;
        }
    }

    Ok(BfsTruncationOutcome {
        captured,
        node_lines,
        omitted_count,
        focused_idx,
        root_title,
    })
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn run_ax_bfs_with_deferral<E, FExpand, FFetch>(
    roots: Vec<E>,
    max_nodes: usize,
    max_depth: usize,
    max_budget_bytes: usize,
    already_expanded_other_windows: bool,
    expand_other_windows: FExpand,
    fetch_node: FFetch,
) -> Result<BfsTruncationOutcome<E>, NativeAxRunError>
where
    E: Clone,
    FExpand: FnMut(&mut VecDeque<(E, usize)>) -> Result<(), NativeAxRunError>,
    FFetch: FnMut(&E, usize, bool, usize, bool, bool) -> Result<Option<AxBfsNodeOutput<E>>, NativeAxRunError>,
{
    run_ax_bfs_with_roots_and_deferral(
        roots,
        Vec::new(),
        max_nodes,
        max_depth,
        max_budget_bytes,
        already_expanded_other_windows,
        expand_other_windows,
        fetch_node,
    )
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn is_app_level_window_role(role: &str) -> bool {
    matches!(role, "AXWindow" | "AXDialog" | "AXSheet")
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn is_modal_ax_window_role(role: &str) -> bool {
    matches!(role, "AXDialog" | "AXSheet")
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn run_ax_bfs_with_truncation<E, FExpand, FFetch>(
    roots: Vec<E>,
    max_nodes: usize,
    max_depth: usize,
    max_budget_bytes: usize,
    already_expanded_other_windows: bool,
    expand_other_windows: FExpand,
    mut fetch_node: FFetch,
) -> Result<BfsTruncationOutcome<E>, NativeAxRunError>
where
    E: Clone,
    FExpand: FnMut(&mut VecDeque<(E, usize)>) -> Result<(), NativeAxRunError>,
    // Returns Ok(Some((is_focused, title_if_root, line, children, direct_omitted_count))) or Ok(None) on benign AX error.
    FFetch: FnMut(&E, usize, bool, usize) -> Result<Option<(bool, Option<String>, String, Vec<E>, usize)>, NativeAxRunError>,
{
    run_ax_bfs_with_deferral(
        roots,
        max_nodes,
        max_depth,
        max_budget_bytes,
        already_expanded_other_windows,
        expand_other_windows,
        |el, depth, skip_children_enqueue, next_idx, _from_deferred, _has_more_primary| {
            Ok(fetch_node(el, depth, skip_children_enqueue, next_idx)?.map(
                |(is_focused, root_title, line, children, direct_omitted)| AxBfsNodeOutput {
                    is_focused,
                    root_title,
                    line,
                    children,
                    direct_omitted,
                    defer_node: false,
                    defer_children: false,
                },
            ))
        },
    )
}

#[cfg(target_os = "macos")]
pub(super) fn ax_check_budget(
    deadline: Instant,
    cancel_flag: &std::sync::atomic::AtomicBool,
) -> Result<(), NativeAxRunError> {
    if cancel_flag.load(std::sync::atomic::Ordering::Acquire) {
        return Err(NativeAxRunError::Fatal {
            error: "authority_revoked".to_string(),
            timed_out: false,
            cancelled: true,
        });
    }
    if Instant::now() >= deadline {
        return Err(NativeAxRunError::Fatal {
            error: "deadline_exceeded".to_string(),
            timed_out: true,
            cancelled: false,
        });
    }
    Ok(())
}

#[cfg(target_os = "macos")]
pub(super) unsafe fn ax_set_remaining_timeout(el: macos_cgevent::AXUIElementRef, deadline: Instant) {
    let rem = remaining_until(deadline).as_secs_f32().clamp(0.01, 1.5);
    macos_cgevent::AXUIElementSetMessagingTimeout(el, rem);
}

#[cfg(target_os = "macos")]
pub(super) fn macos_point_hits_expected_pid(
    details: &[MacosWindowDetail],
    cx: f64,
    cy: f64,
    expected_pid: i64,
) -> bool {
    if expected_pid <= 0 {
        return false;
    }
    for d in details {
        if d.bounds.layer < 0
            || d.bounds.alpha <= 0.01
            || d.bounds.width <= 0.0
            || d.bounds.height <= 0.0
        {
            continue;
        }
        let in_bounds = cx >= d.bounds.x
            && cx <= d.bounds.x + d.bounds.width
            && cy >= d.bounds.y
            && cy <= d.bounds.y + d.bounds.height;
        if in_bounds {
            return d.bounds.pid == expected_pid;
        }
    }
    false
}

#[cfg(target_os = "macos")]
pub(super) unsafe fn ax_copy_attr_owned(el: macos_cgevent::AXUIElementRef, attr_name: &str) -> Option<CfOwned> {
    let key = cf_string(attr_name)?;
    let mut val: macos_cgevent::CFTypeRef = std::ptr::null();
    let rc = macos_cgevent::AXUIElementCopyAttributeValue(el, key.as_ptr(), &mut val);
    if rc == macos_cgevent::K_AX_ERROR_SUCCESS {
        CfOwned::from_retained(val)
    } else {
        None
    }
}

#[cfg(target_os = "macos")]
pub(super) unsafe fn cf_extract_string(val: *const std::ffi::c_void, max_chars: usize) -> Option<String> {
    if val.is_null() {
        return None;
    }
    let tid = macos_cgevent::CFGetTypeID(val);
    if tid == macos_cgevent::CFStringGetTypeID() {
        let s = cfstring_to_rust(val)?;
        let clean: String = s.split_whitespace().collect::<Vec<_>>().join(" ");
        if clean.is_empty() {
            return None;
        }
        let clipped: String = clean.chars().take(max_chars).collect();
        if clean.chars().count() > max_chars {
            Some(format!("{clipped}..."))
        } else {
            Some(clipped)
        }
    } else if tid == macos_cgevent::CFNumberGetTypeID() {
        let mut n: i64 = 0;
        if macos_cgevent::CFNumberGetValue(
            val,
            macos_cgevent::K_CF_NUMBER_SINT64_TYPE,
            (&mut n as *mut i64).cast(),
        ) {
            Some(n.to_string())
        } else {
            None
        }
    } else {
        None
    }
}

#[cfg(target_os = "macos")]
pub(super) unsafe fn ax_extract_frame(
    pos_val: *const std::ffi::c_void,
    size_val: *const std::ffi::c_void,
) -> Option<(f64, f64, f64, f64)> {
    if pos_val.is_null() || size_val.is_null() {
        return None;
    }
    let ax_tid = macos_cgevent::AXValueGetTypeID();
    if macos_cgevent::CFGetTypeID(pos_val) != ax_tid
        || macos_cgevent::CFGetTypeID(size_val) != ax_tid
    {
        return None;
    }
    let mut pt = macos_cgevent::CGPoint::default();
    let mut sz = macos_cgevent::CGSize::default();
    if !macos_cgevent::AXValueGetValue(
        pos_val,
        macos_cgevent::K_AX_VALUE_TYPE_CGPOINT,
        (&mut pt as *mut macos_cgevent::CGPoint).cast(),
    ) || !macos_cgevent::AXValueGetValue(
        size_val,
        macos_cgevent::K_AX_VALUE_TYPE_CGSIZE,
        (&mut sz as *mut macos_cgevent::CGSize).cast(),
    ) {
        return None;
    }
    if pt.x.is_finite() && pt.y.is_finite() && sz.width.is_finite() && sz.height.is_finite() {
        Some((pt.x, pt.y, sz.width, sz.height))
    } else {
        None
    }
}

#[cfg(target_os = "macos")]
pub(super) fn macos_short_ax_role(raw: Option<&str>) -> String {
    match raw {
        Some(r) if !r.is_empty() => {
            if let Some(rest) = r.strip_prefix("AX") {
                let mut chars = rest.chars();
                if let Some(first) = chars.next() {
                    return format!("{}{}", first.to_ascii_lowercase(), chars.as_str());
                }
            }
            r.to_string()
        }
        _ => "element".to_string(),
    }
}

#[cfg(target_os = "macos")]
pub(super) fn macos_largest_visible_window_id(details: &[MacosWindowDetail], pid: i64) -> Option<u32> {
    details
        .iter()
        .filter(|d| {
            d.bounds.pid == pid
                && is_macos_interactive_app_window_layer(d.bounds.layer)
                && d.bounds.width > 0.0
                && d.bounds.height > 0.0
        })
        .max_by(|a, b| {
            let area_a = a.bounds.width * a.bounds.height;
            let area_b = b.bounds.width * b.bounds.height;
            area_a.total_cmp(&area_b)
        })
        .map(|d| d.window_id)
}

