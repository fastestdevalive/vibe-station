#![forbid(unsafe_code)]

use vst_cli::commands;
use vst_cli::output::die;
use vst_cli::program::{
    self, AgentCommand, ArtifactCommand, BrowserCommand, Command, CommentCommand, DaemonCommand,
    FileCommand, FilesCommand, MachineCommand, MemoryCommand, ModeCommand, ProjectCommand,
    SpaceCommand, TerminalCommand, VibeCommand, WorktreeCommand,
};
fn unknown_browser_command(command: &str) -> ! {
    die(
        &format!("Unknown browser command: {command} (see `vst browser --help`)"),
        Some(1),
    )
}

#[tokio::main]
async fn main() -> std::process::ExitCode {
    let raw_args: Vec<String> = std::env::args().collect();
    let entry = vst_cli::dispatch::resolve_entry_mode(&raw_args[0], &raw_args[1..]);
    if entry == vst_cli::dispatch::EntryMode::McpServe {
        // No `init_tracing`: it logs to stdout, which carries `ChildEvent` lines.
        return vst_mcp::run_serve(&raw_args[2..]).await;
    }
    run(entry).await;
    std::process::ExitCode::SUCCESS
}

async fn run(entry: vst_cli::dispatch::EntryMode) {
    if entry == vst_cli::dispatch::EntryMode::Daemon {
        vst_daemon::init_tracing();
        if let Err(e) = vst_daemon::run_daemon(vst_daemon::DaemonOptions::default()).await {
            eprintln!("{e:?}");
            std::process::exit(1);
        }
        return;
    }

    // Release builds use `panic = "abort"`, so `vst … | head` (closed stdout)
    // would otherwise end in SIGABRT. Treat that one failure as a quiet exit.
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let msg = info.to_string();
        if msg.contains("failed printing to stdout") && msg.contains("Broken pipe") {
            std::process::exit(0);
        }
        default_hook(info);
    }));

    let cmd = program::parse_args(std::env::args());
    match cmd {
        Command::Version => {
            println!("{}", vst_daemon::version::current());
        }
        Command::Help => {
            println!(
                "{} — {}\n\n{}",
                program::NAME,
                program::DESCRIPTION,
                program::USAGE
            );
        }
        Command::Mode(mode_cmd) => {
            if let Some(hint) = program::hint_if_dir_collision("mode") {
                eprintln!("{hint}");
            }
            match mode_cmd {
                ModeCommand::Ls { args } => {
                    let opts = match commands::mode::ls::parse_mode_ls_options(&args) {
                        Ok(o) => o,
                        Err(err) => die(&err, Some(1)),
                    };
                    if let Err((err, code)) = commands::mode::ls::run_mode_ls(opts).await {
                        die(&err, Some(code));
                    }
                }
                ModeCommand::Add { args } => {
                    let opts = match commands::mode::add::parse_mode_add_options(&args) {
                        Ok(o) => o,
                        Err(err) => die(&err, Some(1)),
                    };
                    if let Err((err, code)) = commands::mode::add::run_mode_add(opts).await {
                        die(&err, Some(code));
                    }
                }
                ModeCommand::Rm { args } => {
                    let id = args.first().cloned().unwrap_or_default();
                    if let Err((err, code)) = commands::mode::rm::run_mode_rm(&id).await {
                        die(&err, Some(code));
                    }
                }
                ModeCommand::Unknown(args) => {
                    die(
                        &format!("Unknown mode command: {}", args.join(" ")),
                        Some(1),
                    );
                }
            }
        }
        Command::Space(space_cmd) => match space_cmd {
            SpaceCommand::Ls { args } => {
                if let Err((err, code)) = commands::space::run_space_ls(&args).await {
                    die(&err, Some(code));
                }
            }
            SpaceCommand::Create { args } => {
                if let Err((err, code)) = commands::space::run_space_create(&args).await {
                    die(&err, Some(code));
                }
            }
            SpaceCommand::Rename { args } => {
                if let Err((err, code)) = commands::space::run_space_rename(&args).await {
                    die(&err, Some(code));
                }
            }
            SpaceCommand::Icon { args } => {
                if let Err((err, code)) = commands::space::run_space_icon(&args).await {
                    die(&err, Some(code));
                }
            }
            SpaceCommand::Rm { args } => {
                if let Err((err, code)) = commands::space::run_space_rm(&args).await {
                    die(&err, Some(code));
                }
            }
            SpaceCommand::Add { args } => {
                if let Err((err, code)) = commands::space::run_space_add(&args).await {
                    die(&err, Some(code));
                }
            }
            SpaceCommand::Remove { args } => {
                if let Err((err, code)) = commands::space::run_space_remove(&args).await {
                    die(&err, Some(code));
                }
            }
            SpaceCommand::Open { args } => {
                if let Err((err, code)) = commands::space::run_space_open(&args).await {
                    die(&err, Some(code));
                }
            }
            SpaceCommand::Unknown(args) => {
                die(
                    &format!("Unknown space command: {}", args.join(" ")),
                    Some(1),
                );
            }
        },
        Command::Vibe(vibe_cmd) => match vibe_cmd {
            VibeCommand::Ls { args } => {
                if let Err((err, code)) = commands::vibe::run_vibe_ls(&args).await {
                    die(&err, Some(code));
                }
            }
            VibeCommand::Create { args } => {
                if let Err((err, code)) = commands::vibe::run_vibe_create(&args).await {
                    die(&err, Some(code));
                }
            }
            VibeCommand::Rename { args } => {
                if let Err((err, code)) = commands::vibe::run_vibe_rename(&args).await {
                    die(&err, Some(code));
                }
            }
            VibeCommand::Icon { args } => {
                if let Err((err, code)) = commands::vibe::run_vibe_icon(&args).await {
                    die(&err, Some(code));
                }
            }
            VibeCommand::Rm { args } => {
                if let Err((err, code)) = commands::vibe::run_vibe_rm(&args).await {
                    die(&err, Some(code));
                }
            }
            VibeCommand::Edit { args } => {
                if let Err((err, code)) = commands::vibe::run_vibe_edit(&args).await {
                    die(&err, Some(code));
                }
            }
            VibeCommand::Unknown(args) => {
                die(
                    &format!("Unknown vibe command: {}", args.join(" ")),
                    Some(1),
                );
            }
        },
        Command::Machine(machine_cmd) => match machine_cmd {
            MachineCommand::Help => commands::machine::run_machine_help(),
            MachineCommand::Show { args } => {
                if let Err((err, code)) = commands::machine::run_machine_show(&args).await {
                    die(&err, Some(code));
                }
            }
            MachineCommand::Name { args } => {
                if let Err((err, code)) = commands::machine::run_machine_name(&args).await {
                    die(&err, Some(code));
                }
            }
            MachineCommand::Kind { args } => {
                if let Err((err, code)) = commands::machine::run_machine_kind(&args).await {
                    die(&err, Some(code));
                }
            }
            MachineCommand::Unknown(args) => {
                die(
                    &format!("Unknown machine command: {}", args.join(" ")),
                    Some(1),
                );
            }
        },
        Command::Memory(mem_cmd) => match mem_cmd {
            MemoryCommand::Ls { args } => {
                if let Err((err, code)) = commands::memory::run_memory_list(&args).await {
                    die(&err, Some(code));
                }
            }
            MemoryCommand::Add { args } => {
                if let Err((err, code)) = commands::memory::run_memory_add(&args).await {
                    die(&err, Some(code));
                }
            }
            MemoryCommand::Replace { args } => {
                if let Err((err, code)) = commands::memory::run_memory_replace(&args).await {
                    die(&err, Some(code));
                }
            }
            MemoryCommand::Remove { args } => {
                if let Err((err, code)) = commands::memory::run_memory_remove(&args).await {
                    die(&err, Some(code));
                }
            }
            MemoryCommand::Read { args } => {
                if let Err((err, code)) = commands::memory::run_memory_read(&args).await {
                    die(&err, Some(code));
                }
            }
            MemoryCommand::Unknown(args) => {
                die(
                    &format!("Unknown memory command: {}", args.join(" ")),
                    Some(1),
                );
            }
        },
        Command::Agent(agent_cmd) => {
            if let Some(hint) = program::hint_if_dir_collision("agent") {
                eprintln!("{hint}");
            }
            match agent_cmd {
                AgentCommand::Create { args } => {
                    let opts = match commands::agent::create::parse_agent_create_options(&args) {
                        Ok(o) => o,
                        Err(err) => die(&err, Some(1)),
                    };
                    if let Err((err, code)) = commands::agent::create::run_agent_create(opts).await
                    {
                        die(&err, Some(code));
                    }
                }
                AgentCommand::Ls { args } => {
                    let opts = match commands::agent::ls::parse_session_ls_options(&args) {
                        Ok(o) => o,
                        Err(err) => die(&err, Some(1)),
                    };
                    if let Err((err, code)) = commands::agent::ls::run_session_ls(opts).await {
                        die(&err, Some(code));
                    }
                }
                AgentCommand::Info { args } => {
                    let opts = match commands::agent::info::parse_session_info_options(&args) {
                        Ok(o) => o,
                        Err(err) => die(&err, Some(1)),
                    };
                    if let Err((err, code)) = commands::agent::info::run_session_info(opts).await {
                        die(&err, Some(code));
                    }
                }
                AgentCommand::Terminate { args } => {
                    let id = args.first().cloned();
                    if let Err((err, code)) =
                        commands::agent::terminate::run_session_terminate(id).await
                    {
                        die(&err, Some(code));
                    }
                }
                AgentCommand::Attach { args } => {
                    let id = args.first().cloned().unwrap_or_default();
                    if let Err((err, code)) = commands::agent::attach::run_session_attach(&id).await
                    {
                        if !err.is_empty() {
                            die(&err, Some(code));
                        } else {
                            std::process::exit(code);
                        }
                    }
                }
                AgentCommand::Restore { args } => {
                    let id = args.first().cloned().unwrap_or_default();
                    if let Err((err, code)) =
                        commands::agent::restore::run_session_restore(&id).await
                    {
                        die(&err, Some(code));
                    }
                }
                AgentCommand::Output { args } => {
                    let opts = match commands::agent::output::parse_session_output_options(&args) {
                        Ok(o) => o,
                        Err(err) => die(&err, Some(1)),
                    };
                    if let Err((err, code)) =
                        commands::agent::output::run_session_output(opts).await
                    {
                        die(&err, Some(code));
                    }
                }
                AgentCommand::Transcript { args } => {
                    let opts = match commands::agent::transcript::parse_session_transcript_options(
                        &args,
                    ) {
                        Ok(o) => o,
                        Err(err) => die(&err, Some(1)),
                    };
                    if let Err((err, code)) =
                        commands::agent::transcript::run_session_transcript(opts).await
                    {
                        die(&err, Some(code));
                    }
                }
                AgentCommand::StartFresh { args } => {
                    let opts = match commands::agent::start_fresh::parse_session_start_fresh_options(
                        &args,
                    ) {
                        Ok(o) => o,
                        Err(err) => die(&err, Some(1)),
                    };
                    if let Err((err, code)) =
                        commands::agent::start_fresh::run_session_start_fresh(opts).await
                    {
                        die(&err, Some(code));
                    }
                }
                AgentCommand::Clear { args } => {
                    let opts =
                        match commands::agent::start_fresh::parse_session_clear_options(&args) {
                            Ok(o) => o,
                            Err(err) => die(&err, Some(1)),
                        };
                    if let Err((err, code)) =
                        commands::agent::start_fresh::run_session_start_fresh(opts).await
                    {
                        die(&err, Some(code));
                    }
                }
                AgentCommand::Switch { args } => {
                    let opts = match commands::agent::switch::parse_session_switch_options(&args) {
                        Ok(o) => o,
                        Err(err) => die(&err, Some(1)),
                    };
                    if let Err((err, code)) =
                        commands::agent::switch::run_session_switch(opts).await
                    {
                        die(&err, Some(code));
                    }
                }
                AgentCommand::Previous { args } => {
                    let opts =
                        match commands::agent::previous::parse_session_previous_options(&args) {
                            Ok(o) => o,
                            Err(err) => die(&err, Some(1)),
                        };
                    if let Err((err, code)) =
                        commands::agent::previous::run_session_previous(opts).await
                    {
                        die(&err, Some(code));
                    }
                }
                AgentCommand::Handoff { args } => {
                    let id = args.first().cloned().unwrap_or_default();
                    if let Err((err, code)) =
                        commands::agent::handoff::run_session_handoff(&id).await
                    {
                        die(&err, Some(code));
                    }
                }
                AgentCommand::Rename { args } => {
                    let opts = match commands::agent::rename::parse_session_rename_options(&args) {
                        Ok(o) => o,
                        Err(err) => die(&err, Some(1)),
                    };
                    if let Err((err, code)) =
                        commands::agent::rename::run_session_rename(opts).await
                    {
                        die(&err, Some(code));
                    }
                }
                AgentCommand::Mode { args } => {
                    let opts = match commands::agent::mode::parse_agent_mode_options(&args) {
                        Ok(o) => o,
                        Err(err) => die(&err, Some(1)),
                    };
                    if let Err((err, code)) = commands::agent::mode::run_agent_mode(opts).await {
                        die(&err, Some(code));
                    }
                }
                AgentCommand::Name { args } => {
                    let opts = match commands::agent::name::parse_agent_name_options(&args) {
                        Ok(o) => o,
                        Err(err) => die(&err, Some(1)),
                    };
                    if let Err((err, code)) = commands::agent::name::run_agent_name(opts).await {
                        die(&err, Some(code));
                    }
                }
                AgentCommand::Send { args } => {
                    let opts = match commands::agent::send::parse_session_send_options(&args) {
                        Ok(o) => o,
                        Err(err) => die(&err, Some(1)),
                    };
                    if let Err((err, code)) = commands::agent::send::run_session_send(opts).await {
                        die(&err, Some(code));
                    }
                }
                AgentCommand::Stop { args } => {
                    let id = args.first().cloned().unwrap_or_default();
                    if let Err((err, code)) = commands::agent::stop::run_session_stop(&id).await {
                        die(&err, Some(code));
                    }
                }
                AgentCommand::Wait { args } => {
                    let opts = match commands::agent::wait::parse_agent_wait_options(&args) {
                        Ok(o) => o,
                        Err(err) => die(&err, Some(1)),
                    };
                    if let Err((err, code)) = commands::agent::wait::run_session_wait(opts).await {
                        die(&err, Some(code));
                    }
                }
                AgentCommand::Unknown(args) => {
                    die(
                        &format!("Unknown agent command: {}", args.join(" ")),
                        Some(1),
                    );
                }
            }
        }
        Command::Terminal(terminal_cmd) => {
            if let Some(hint) = program::hint_if_dir_collision("terminal") {
                eprintln!("{hint}");
            }
            match terminal_cmd {
                TerminalCommand::Create { args } => {
                    let opts =
                        match commands::terminal::create::parse_terminal_create_options(&args) {
                            Ok(o) => o,
                            Err(err) => die(&err, Some(1)),
                        };
                    if let Err((err, code)) =
                        commands::terminal::create::run_terminal_create(opts).await
                    {
                        die(&err, Some(code));
                    }
                }
                TerminalCommand::Ls { args } => {
                    let opts = match commands::agent::ls::parse_session_ls_options(&args) {
                        Ok(o) => o,
                        Err(err) => die(&err, Some(1)),
                    };
                    if let Err((err, code)) = commands::agent::ls::run_session_ls(opts).await {
                        die(&err, Some(code));
                    }
                }
                TerminalCommand::Info { args } => {
                    let opts = match commands::agent::info::parse_session_info_options(&args) {
                        Ok(o) => o,
                        Err(err) => die(&err, Some(1)),
                    };
                    if let Err((err, code)) = commands::agent::info::run_session_info(opts).await {
                        die(&err, Some(code));
                    }
                }
                TerminalCommand::Terminate { args } => {
                    let id = args.first().cloned();
                    if let Err((err, code)) =
                        commands::agent::terminate::run_session_terminate(id).await
                    {
                        die(&err, Some(code));
                    }
                }
                TerminalCommand::Attach { args } => {
                    let id = args.first().cloned().unwrap_or_default();
                    if let Err((err, code)) = commands::agent::attach::run_session_attach(&id).await
                    {
                        if !err.is_empty() {
                            die(&err, Some(code));
                        } else {
                            std::process::exit(code);
                        }
                    }
                }
                TerminalCommand::Output { args } => {
                    let opts = match commands::agent::output::parse_session_output_options(&args) {
                        Ok(o) => o,
                        Err(err) => die(&err, Some(1)),
                    };
                    if let Err((err, code)) =
                        commands::agent::output::run_session_output(opts).await
                    {
                        die(&err, Some(code));
                    }
                }
                TerminalCommand::Rename { args } => {
                    let opts = match commands::agent::rename::parse_session_rename_options(&args) {
                        Ok(o) => o,
                        Err(err) => die(&err, Some(1)),
                    };
                    if let Err((err, code)) =
                        commands::agent::rename::run_session_rename(opts).await
                    {
                        die(&err, Some(code));
                    }
                }
                TerminalCommand::Unknown(args) => {
                    die(
                        &format!("Unknown terminal command: {}", args.join(" ")),
                        Some(1),
                    );
                }
            }
        }
        Command::Worktree(wt_cmd) => {
            if let Some(hint) = program::hint_if_dir_collision("worktree") {
                eprintln!("{hint}");
            }
            match wt_cmd {
                WorktreeCommand::Create { args } => {
                    let opts =
                        match commands::worktree::create::parse_worktree_create_options(&args) {
                            Ok(o) => o,
                            Err(err) => die(&err, Some(1)),
                        };
                    if let Err((err, code)) =
                        commands::worktree::create::run_worktree_create(opts).await
                    {
                        die(&err, Some(code));
                    }
                }
                WorktreeCommand::Rm { args } => {
                    let opts = match commands::worktree::rm::parse_worktree_rm_options(&args) {
                        Ok(o) => o,
                        Err(err) => die(&err, Some(1)),
                    };
                    if let Err((err, code)) = commands::worktree::rm::run_worktree_rm(opts).await {
                        die(&err, Some(code));
                    }
                }
                WorktreeCommand::Done { args } => {
                    let id = args.first().cloned().unwrap_or_default();
                    if let Err((err, code)) = commands::worktree::done::run_worktree_done(&id).await
                    {
                        die(&err, Some(code));
                    }
                }
                WorktreeCommand::Ls { args } => {
                    let opts = match commands::worktree::ls::parse_worktree_ls_options(&args) {
                        Ok(o) => o,
                        Err(err) => die(&err, Some(1)),
                    };
                    if let Err((err, code)) = commands::worktree::ls::run_worktree_ls(opts).await {
                        die(&err, Some(code));
                    }
                }
                WorktreeCommand::Info { args } => {
                    let opts = match commands::worktree::info::parse_worktree_info_options(&args) {
                        Ok(o) => o,
                        Err(err) => die(&err, Some(1)),
                    };
                    if let Err((err, code)) =
                        commands::worktree::info::run_worktree_info(opts).await
                    {
                        die(&err, Some(code));
                    }
                }
                WorktreeCommand::Rename { args } => {
                    let opts =
                        match commands::worktree::rename::parse_worktree_rename_options(&args) {
                            Ok(o) => o,
                            Err(err) => die(&err, Some(1)),
                        };
                    if let Err((err, code)) =
                        commands::worktree::rename::run_worktree_rename(opts).await
                    {
                        die(&err, Some(code));
                    }
                }
                WorktreeCommand::Name { args } => {
                    let opts = match commands::worktree::name::parse_worktree_name_options(&args) {
                        Ok(o) => o,
                        Err(err) => die(&err, Some(1)),
                    };
                    if let Err((err, code)) =
                        commands::worktree::name::run_worktree_name(opts).await
                    {
                        die(&err, Some(code));
                    }
                }
                WorktreeCommand::Unknown(args) => {
                    die(
                        &format!("Unknown worktree command: {}", args.join(" ")),
                        Some(1),
                    );
                }
            }
        }
        Command::Project(proj_cmd) => {
            if let Some(hint) = program::hint_if_dir_collision("project") {
                eprintln!("{hint}");
            }
            match proj_cmd {
                ProjectCommand::Help => {
                    println!("{}", program::PROJECT_USAGE);
                }
                ProjectCommand::Add { args } => {
                    let opts = match commands::project::add::parse_project_add_options(&args) {
                        Ok(o) => o,
                        Err(err) => die(&err, Some(1)),
                    };
                    if let Err((err, code)) = commands::project::add::run_project_add(opts).await {
                        die(&err, Some(code));
                    }
                }
                ProjectCommand::Create { args } => {
                    let opts = match commands::project::create::parse_project_create_options(&args)
                    {
                        Ok(o) => o,
                        Err(err) => die(&err, Some(1)),
                    };
                    if let Err((err, code)) =
                        commands::project::create::run_project_create(opts).await
                    {
                        die(&err, Some(code));
                    }
                }
                ProjectCommand::Rm { args } => {
                    let id = args.first().cloned().unwrap_or_default();
                    if let Err((err, code)) = commands::project::rm::run_project_rm(&id).await {
                        die(&err, Some(code));
                    }
                }
                ProjectCommand::Ls { args } => {
                    let opts = match commands::project::ls::parse_project_ls_options(&args) {
                        Ok(o) => o,
                        Err(err) => die(&err, Some(1)),
                    };
                    if let Err((err, code)) = commands::project::ls::run_project_ls(opts).await {
                        die(&err, Some(code));
                    }
                }
                ProjectCommand::Info { args } => {
                    let opts = match commands::project::info::parse_project_info_options(&args) {
                        Ok(o) => o,
                        Err(err) => die(&err, Some(1)),
                    };
                    if let Err((err, code)) = commands::project::info::run_project_info(opts).await
                    {
                        die(&err, Some(code));
                    }
                }
                ProjectCommand::Icon { args } => {
                    let opts = match commands::project::icon::parse_project_icon_options(&args) {
                        Ok(o) => o,
                        Err(err) => die(&err, Some(1)),
                    };
                    if let Err((err, code)) = commands::project::icon::run_project_icon(opts).await
                    {
                        die(&err, Some(code));
                    }
                }
                ProjectCommand::Unknown(args) => {
                    die(
                        &format!("Unknown project command: {}", args.join(" ")),
                        Some(1),
                    );
                }
            }
        }
        Command::File(file_cmd) => {
            if let Some(hint) = program::hint_if_dir_collision("file") {
                eprintln!("{hint}");
            }
            match file_cmd {
                FileCommand::Open { args } => {
                    let opts = match commands::file::open::parse_file_open_options(&args) {
                        Ok(o) => o,
                        Err(err) => die(&err, Some(1)),
                    };
                    if let Err((err, code)) = commands::file::open::run_file_open(opts).await {
                        die(&err, Some(code));
                    }
                }
                FileCommand::Unknown(args) => {
                    die(
                        &format!("Unknown file command: {}", args.join(" ")),
                        Some(1),
                    );
                }
            }
        }
        Command::Files(files_cmd) => {
            if let Some(hint) = program::hint_if_dir_collision("files") {
                eprintln!("{hint}");
            }
            match files_cmd {
                FilesCommand::Ls { args } => {
                    let opts = match commands::files::ls::parse_files_ls_options(&args) {
                        Ok(o) => o,
                        Err(err) => die(&err, Some(1)),
                    };
                    if let Err((err, code)) = commands::files::ls::run_files_ls(opts).await {
                        die(&err, Some(code));
                    }
                }
                FilesCommand::Open { args } => {
                    let opts = match commands::files::open::parse_files_open_options(&args) {
                        Ok(o) => o,
                        Err(err) => die(&err, Some(1)),
                    };
                    if let Err((err, code)) = commands::files::open::run_files_open(opts).await {
                        die(&err, Some(code));
                    }
                }
                FilesCommand::Close { args } => {
                    let opts = match commands::files::close::parse_files_close_options(&args) {
                        Ok(o) => o,
                        Err(err) => die(&err, Some(1)),
                    };
                    if let Err((err, code)) = commands::files::close::run_files_close(opts).await {
                        die(&err, Some(code));
                    }
                }
                FilesCommand::Unknown(args) => {
                    die(
                        &format!("Unknown files command: {}", args.join(" ")),
                        Some(1),
                    );
                }
            }
        }
        Command::Artifact(artifact_cmd) => match artifact_cmd {
            ArtifactCommand::Add { args } => {
                let opts = match commands::artifact::add::parse_artifact_add_options(&args) {
                    Ok(o) => o,
                    Err(err) => die(&err, Some(1)),
                };
                finish_artifact(commands::artifact::add::run_artifact_add(opts).await);
            }
            ArtifactCommand::List { args } => {
                let opts = match commands::artifact::list::parse_artifact_list_options(&args) {
                    Ok(o) => o,
                    Err(err) => die(&err, Some(1)),
                };
                finish_artifact(commands::artifact::list::run_artifact_list(opts).await);
            }
            ArtifactCommand::Pin { args } => {
                let opts = match commands::artifact::pin::parse_artifact_pin_options(&args) {
                    Ok(o) => o,
                    Err(err) => die(&err, Some(1)),
                };
                finish_artifact(commands::artifact::pin::run_artifact_pin(opts).await);
            }
            ArtifactCommand::Help { add: true } => println!("{}", program::ARTIFACT_ADD_USAGE),
            ArtifactCommand::Help { add: false } => println!("{}", program::ARTIFACT_USAGE),
            ArtifactCommand::Unknown(args) => {
                die(
                    &format!("Unknown artifact command: {}", args.join(" ")),
                    Some(1),
                );
            }
        },
        Command::Device(args) => match commands::device::parse_device_command(&args) {
            Ok(command) => {
                if let Err((message, code)) = commands::device::run_device(command).await {
                    die(&message, Some(code));
                }
            }
            Err(message) => die(&message, Some(1)),
        },
        Command::Comment(comment_cmd) => match comment_cmd {
            CommentCommand::List { args } => {
                let opts = match commands::comment::list::parse_comment_list_options(&args) {
                    Ok(o) => o,
                    Err(err) => die(&err, Some(1)),
                };
                finish_artifact(commands::comment::list::run_comment_list(opts).await);
            }
            CommentCommand::Show { args } => {
                let opts = match commands::comment::show::parse_comment_show_options(&args) {
                    Ok(o) => o,
                    Err(err) => die(&err, Some(1)),
                };
                finish_artifact(commands::comment::show::run_comment_show(opts).await);
            }
            CommentCommand::Reply { args } => {
                let answer = match commands::comment::answer::parse_comment_reply(&args) {
                    Ok(a) => a,
                    Err(err) => die(&err, Some(1)),
                };
                finish_artifact(commands::comment::answer::run_comment_answer(answer).await);
            }
            CommentCommand::Resolve { args } => {
                let answer = match commands::comment::answer::parse_comment_resolve(&args) {
                    Ok(a) => a,
                    Err(err) => die(&err, Some(1)),
                };
                finish_artifact(commands::comment::answer::run_comment_answer(answer).await);
            }
            CommentCommand::Unknown(args) => {
                die(
                    &format!("Unknown comment command: {}", args.join(" ")),
                    Some(1),
                );
            }
        },
        Command::Browser(browser_cmd) => {
            let (sub, args) = match browser_cmd {
                BrowserCommand::Open { args } => ("open", args),
                BrowserCommand::Reload { args } => ("reload", args),
                BrowserCommand::Back { args } => ("back", args),
                BrowserCommand::Forward { args } => ("forward", args),
                BrowserCommand::Url { args } => ("url", args),
                BrowserCommand::Snapshot { args } => ("snapshot", args),
                BrowserCommand::Screenshot { args } => ("screenshot", args),
                BrowserCommand::Console { args } => ("console", args),
                BrowserCommand::Click { args } => ("click", args),
                BrowserCommand::Fill { args } => ("fill", args),
                BrowserCommand::Press { args } => ("press", args),
                BrowserCommand::Scroll { args } => ("scroll", args),
                BrowserCommand::Wait { args } => ("wait", args),
                BrowserCommand::Eval { args } => ("eval", args),
                BrowserCommand::Help { command } => {
                    let usage = match command.as_deref() {
                        Some(c) => program::browser_command_usage(c),
                        None => Some(program::BROWSER_USAGE),
                    };
                    match usage {
                        Some(u) => println!("{u}"),
                        None => unknown_browser_command(&command.unwrap_or_default()),
                    }
                    return;
                }
                BrowserCommand::Unknown(args) => unknown_browser_command(&args.join(" ")),
            };
            if let Err((err, code)) = commands::browser::run_browser(sub, &args).await {
                die(&err, Some(code));
            }
        }
        Command::Daemon(daemon_cmd) => {
            if let Some(hint) = program::hint_if_dir_collision("daemon") {
                eprintln!("{hint}");
            }
            match daemon_cmd {
                DaemonCommand::Status { json } => {
                    let opts = commands::daemon::status::DaemonStatusOptions { json };
                    if let Err((err, code)) =
                        commands::daemon::status::run_daemon_status(opts).await
                    {
                        die(&err, Some(code));
                    }
                }
                DaemonCommand::Stop => {
                    if let Err((err, code)) = commands::daemon::stop::run_daemon_stop().await {
                        die(&err, Some(code));
                    }
                }
                DaemonCommand::Restart { help: true, .. } => {
                    println!("{}", program::RESTART_USAGE);
                }
                DaemonCommand::Restart { yes, .. } => {
                    let code = commands::daemon::restart::run_restart(yes, false).await;
                    if code != 0 {
                        std::process::exit(code);
                    }
                }
                DaemonCommand::RestartWatch(args) => match args {
                    Ok(args) => std::process::exit(
                        vst_daemon::update::run_watch(args.with_env_nonce()).await,
                    ),
                    Err(e) => {
                        eprintln!("vst daemon _restart-watch: {e}");
                        std::process::exit(2);
                    }
                },
                DaemonCommand::Run => {
                    // Defensive fallback — normal dispatch intercepts "daemon
                    // run" before parse_args ever runs (see dispatch.rs).
                    vst_daemon::init_tracing();
                    if let Err(e) =
                        vst_daemon::run_daemon(vst_daemon::DaemonOptions::default()).await
                    {
                        eprintln!("{e:?}");
                        std::process::exit(1);
                    }
                }
                DaemonCommand::Unknown(args) => {
                    die(
                        &format!("Unknown daemon command: {}", args.join(" ")),
                        Some(1),
                    );
                }
            }
        }
        Command::Open(args) => {
            let opts = match commands::open::parse_open_options(&args.args) {
                Ok(o) => o,
                Err(err) => die(&err, Some(1)),
            };
            if let Err((err, code)) = commands::open::run_open(opts).await {
                die(&err, Some(code));
            }
        }
        Command::Status(args) => {
            let opts = match commands::status::parse_status_options(&args.args) {
                Ok(o) => o,
                Err(err) => die(&err, Some(1)),
            };
            if let Err((err, code)) = commands::status::run_status(opts).await {
                die(&err, Some(code));
            }
        }
        Command::Summary(args) => {
            let opts = match commands::summary::parse_summary_options(&args.args) {
                Ok(o) => o,
                Err(err) => die(&err, Some(1)),
            };
            if let Err((err, code)) = commands::summary::run_summary(opts).await {
                die(&err, Some(code));
            }
        }
        Command::Doctor(args) => {
            if let Err(err) = commands::doctor::parse_doctor_options(&args.args) {
                die(&err, Some(1));
            }
            if let Err((err, code)) = commands::doctor::run_doctor().await {
                if !err.is_empty() {
                    die(&err, Some(code));
                } else {
                    std::process::exit(code);
                }
            }
        }
        Command::Update(args) => {
            let code = commands::update::run_update(args).await;
            std::process::exit(code);
        }
        _ => {
            eprintln!("Command not yet implemented in Rust port");
        }
    }
}

/// Exit like `die`, except an empty message means the per-path errors were
/// already printed and only the exit code remains.
fn finish_artifact(result: Result<(), (String, i32)>) {
    if let Err((msg, code)) = result {
        if msg.is_empty() {
            std::process::exit(code);
        }
        die(&msg, Some(code));
    }
}
