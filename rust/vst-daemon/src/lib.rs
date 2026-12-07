#![forbid(unsafe_code)]

pub mod account_errors;
pub mod account_folder_routes;
pub mod account_routes;
pub mod account_signin;
pub mod accounts_wiring;
pub mod agy_stream_acp_cmd;
pub mod artifact_boot;
pub mod artifact_routes;
pub mod dashboard_grouping;
pub mod dashboard_layout;
pub mod doctor;
pub mod draft_text;
pub mod env_setup;
pub mod limits_wiring;
pub mod lock;
pub mod network;
pub mod origin_policy;
pub mod port;
pub mod review_boot;
pub mod review_routes;
pub mod run;
pub mod self_name;
pub mod server;
pub mod stale;
pub mod update;
pub mod version;
pub mod wallpaper_routes;

pub use agy_stream_acp_cmd::run_agy_stream_acp;
pub use run::{init_tracing, run_daemon, DaemonOptions};
