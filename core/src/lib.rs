// Core runs on Linux, WSL2 on Windows included, and on macOS (README,
// Requirements); there is no native Windows build. Code that needs Unix,
// such as a Claude bridge's pipes and their handoff in an update (YN-266),
// relies on this boundary rather than a `cfg(unix)` of its own.
#[cfg(not(unix))]
compile_error!("Yuzuno Core builds only for Unix targets: Linux (WSL2 included) and macOS");

mod codex_context;
pub mod agent_defaults;
pub mod agent_roles;
mod executor_archive;
mod executor_archiving;
mod executor_lifecycle;
mod executor_live;
mod executor_overview;
pub mod executor_templates;
pub mod executor_template_changes;
pub mod handover;
pub mod handover_tools;
mod executor_dispatch;
mod executor_release;
mod executor_slots;
mod executor_start;
mod executor_temp;
mod executor_temp_usage;
pub mod appearance_preset;
pub mod background_shells;
pub mod backlog;
mod brief_turns;
pub mod claude;
mod claude_job_waits;
mod claude_remote;
mod claude_permissions;
mod claude_history;
pub mod claude_checkpoints;
pub mod claude_commands;
pub mod claude_mcp;
pub mod claude_quota;
pub mod claude_sign_in;
pub mod claude_sessions;
mod claude_sdk;
mod claude_io;
pub mod client_view;
pub mod conversation_window;
pub mod codex_sessions;
pub mod codex_skills;
pub mod codex_goal;
pub mod codex_diff;
pub mod codex_terminals;
pub mod codex_mcp;
pub mod codex_plan;
pub mod codex_usage;
pub mod collaboration_mcp;
pub(crate) mod mcp_views;
pub mod collaboration_credentials;
pub mod collaboration_runtime;
pub mod collaboration_store;
pub mod commit_sha;
mod mailbox_notice;
mod mail_wake;
mod session_baseline;
mod input_origin;
pub mod conversation_time;
pub mod data_dir;
pub mod db;
pub mod dsh;
/// dsh Agents on the process layer (YN-119 S2a).
mod dsh_agent;
/// The file fence of a dsh executor at Auto-approve (YN-277): what its file tools read, and where they write.
mod dsh_fence;
pub mod events;
pub mod gpu_sampler;
pub mod machine_load;
mod machine_list;
pub mod machine_first_run;
pub mod folder_list;
pub mod machines;
pub mod model;
pub mod message_content;
pub(crate) mod permission_levels;
pub mod permissions;
pub mod project_brief;
pub mod projects;
pub mod project_requests;
pub(crate) mod task_keys;
pub mod github;
pub mod guide;
pub mod health;
pub mod lane;
pub(crate) mod https;
pub mod pr_review;
pub mod pr_operations;
pub mod merge_queue;
pub mod jobs;
pub mod ci_monitor;
pub mod input_files;
pub mod input_images;
mod clarifications;
pub mod older_cores;
pub mod opencode;
mod opencode_agent;
/// How Core is to answer an OpenCode executor's permission requests at
/// Auto-approve (YN-78 S4a): passive, used nowhere yet.
mod opencode_permissions;
mod opencode_protection;
mod opencode_responder;
pub mod opencode_commands;
pub mod opencode_login;
mod opencode_fork_check;
pub mod opencode_v2;
pub mod opencode_revert_files;
pub mod opencode_transfer;
pub mod rail;
pub mod routing_accounts;
pub mod routing_keys;
pub mod routing_launch;
pub mod routing_models;
pub mod routing_policy;
pub mod routing_readings;
pub mod record_rows;
pub mod reads;
pub mod remote;
pub mod remote_access;
pub mod remote_service;
pub mod services;
pub mod sign_in_drivers;
pub mod sign_in_launch;
pub mod previews;
/// The test binary's allocator, watched (project_brief, previews).
#[cfg(test)]
mod test_alloc;
/// Free loopback ports every test module shares (YN-20).
#[cfg(test)]
mod test_ports;
/// What tests see of Linux and macOS alike: processes, home folders (YN-108).
#[cfg(test)]
pub(crate) mod test_platform;
/// Python 3.6 compatibility of the Jobs helpers (YN-83).
#[cfg(test)]
mod python_compat_tests;
mod service_jobs;
mod remote_images;
mod remote_files;
pub mod results;
mod runtime_paths;
pub mod rpc;
pub mod rewind;
pub mod server;
pub mod store;
pub mod subagents;
pub mod storage_overview;
pub mod task_proposals;
pub mod task_workspaces;
mod build_output;
mod build_cleanup;
mod cleanup_plans;
pub mod updates;
mod waits_live;
pub mod runtime_diag;
pub mod workspace;
pub mod workspace_listing;
pub mod workspace_backup;
mod web_push;
mod widgets;
// The widget transform runner's launch, for main.rs and the tests of the
// real binary (tests/widget_runner.rs); the rest of widgets stays private.
pub use widgets::runner as widget_runner;

pub mod delivery;
pub mod disconnect;
pub mod heap;
pub mod history_composition;
