use super::*;

async fn wait(minutes: u64) {
    tokio::time::advance(Duration::from_secs(minutes * 60)).await;
}

#[tokio::test(start_paused = true)]
async fn quiet_agents_and_idle_users_let_go_but_not_during_an_install() {
    let mut control = Control::default();
    control.agent_act("a", None, None).expect("claim");
    wait(6).await;
    control.expire(true);
    assert!(control.agent_drives());
    control.expire(false);
    assert_eq!(control.holder(), None);

    let stop = control.agent_act("a", None, None).expect("claim");
    assert!(control.user_take(false));
    assert!(stop.is_cancelled());
    wait(9).await;
    control.expire(false);
    assert_eq!(control.session(), Some("a"));
    wait(1).await;
    control.expire(false);
    assert_eq!(control.holder(), None, "never back to the agent");
}

#[tokio::test(start_paused = true)]
async fn an_agent_that_stopped_working_lets_go_after_a_grace() {
    let secs = |s| tokio::time::advance(Duration::from_secs(s));
    let mut control = Control::default();
    control.agent_act("a", None, None).expect("claim");
    // Working again, or another command, cancels the grace.
    for command in [false, true] {
        control.session_rests("a", true);
        secs(9).await;
        if command {
            control.agent_alive("a", None);
        } else {
            control.session_rests("a", false);
        }
        secs(9).await;
        control.expire(false);
        assert!(control.agent_drives());
    }
    control.session_rests("a", true);
    secs(5).await;
    // Saying so again does not restart it.
    control.session_rests("a", true);
    secs(5).await;
    control.expire(false);
    assert_eq!(control.holder(), None);
}

#[tokio::test]
async fn sessions_ending_moving_and_being_deleted() {
    let mut control = Control::default();
    control.agent_act("a", None, None).expect("claim");
    control.session_moved("a", "a2");
    control.session_ended("a");
    assert_eq!(control.session(), Some("a2"));
    control.user_take(false);
    control.session_ended("a2");
    assert_eq!(control.session(), Some("a2"), "still paused");
    control.session_moved("a2", "a3");
    control.session_deleted("a3");
    assert_eq!(control.hand_back(), Err(DeviceError::NoAgent));
}

#[tokio::test(start_paused = true)]
async fn only_touching_a_free_device_lets_go_after_a_minute() {
    let mut control = Control::default();
    control.user_take(false);
    wait(1).await;
    control.expire(false);
    assert_eq!(control.holder(), None);
    control.user_take(true);
    wait(9).await;
    control.expire(false);
    assert!(control.user_holds());
}

#[tokio::test]
async fn a_failed_hand_back_returns_the_device_unless_claimed_since() {
    let mut control = Control::default();
    control.agent_act("a", None, None).expect("claim");
    control.user_take(false);
    let (id, _) = control.hand_back().expect("hand back");
    control.session_ended("a");
    control.undo_hand_back(id);
    assert!(control.user_holds());
    assert_eq!(control.session(), Some("a"), "still paused");

    let (id, _) = control.hand_back().expect("hand back");
    control.session_ended("a");
    control.agent_act("b", None, None).expect("claim");
    control.undo_hand_back(id);
    assert_eq!(control.session(), Some("b"));
}

#[tokio::test]
async fn a_press_that_takes_over_is_swallowed_whole() {
    let mut control = Control::default();
    control.agent_act("a", None, None).expect("claim");
    assert_eq!(
        control.user_touch(1, TouchPhase::Down),
        TouchGate::Swallow(true)
    );
    for phase in [TouchPhase::Move, TouchPhase::Up] {
        assert_eq!(control.user_touch(1, phase), TouchGate::Swallow(false));
    }
    assert_eq!(control.user_touch(1, TouchPhase::Down), TouchGate::Send);
}
