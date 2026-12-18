#pragma once

namespace imcodes::aidesk::cu_server {

// Returns true when invoked with `--aidesk-cu-server` headless stdio server flag.
bool IsCuServerInvocation(int argc, char* argv[]);

// Runs the persistent JSONL stdio server inside the signed aiDesk.to app bundle.
int CuServerMain(int argc, char* argv[]);

}  // namespace imcodes::aidesk::cu_server
