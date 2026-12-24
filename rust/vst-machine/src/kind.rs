//! Pure mapping from raw host facts to a [`MachineKind`].

use vst_types::MachineKind;

/// Raw facts gathered by the probes; each is `None` when not available.
#[derive(Clone, Copy, Default)]
pub(crate) struct KindInputs<'a> {
    /// macOS `system_profiler` `machine_name`.
    pub(crate) mac_name: Option<&'a str>,
    /// Linux device-tree `model`.
    pub(crate) device_tree_model: Option<&'a str>,
    /// `systemd-detect-virt --vm` output, or `wsl`.
    pub(crate) virt: Option<&'a str>,
    /// DMI `chassis_type`.
    pub(crate) chassis_type: Option<u32>,
}

/// Device tree beats virtualisation, which beats the chassis type.
pub(crate) fn map_kind(inputs: KindInputs<'_>) -> MachineKind {
    if let Some(name) = inputs.mac_name {
        return mac_kind(name);
    }
    if inputs
        .device_tree_model
        .is_some_and(|m| m.contains("Raspberry Pi"))
    {
        return MachineKind::Pi;
    }
    match inputs.virt.map(str::trim) {
        Some("wsl") => return MachineKind::Unknown,
        Some("" | "none") | None => {}
        // Local VMs also show as cloud.
        Some(_) => return MachineKind::Cloud,
    }
    inputs
        .chassis_type
        .map_or(MachineKind::Unknown, chassis_kind)
}

fn mac_kind(name: &str) -> MachineKind {
    let name = name.trim();
    if name.starts_with("MacBook") {
        MachineKind::Laptop
    } else if name.starts_with("iMac") {
        MachineKind::Imac
    } else {
        match name {
            "Mac mini" => MachineKind::Mini,
            "Mac Studio" => MachineKind::Studio,
            "Mac Pro" => MachineKind::Tower,
            _ => MachineKind::Unknown,
        }
    }
}

fn chassis_kind(chassis: u32) -> MachineKind {
    match chassis {
        8 | 9 | 10 | 14 | 31 | 32 => MachineKind::Laptop,
        3..=7 | 15 | 16 => MachineKind::Tower,
        13 => MachineKind::Imac,
        35 | 36 => MachineKind::Mini,
        17 | 23 | 28 | 29 => MachineKind::Server,
        _ => MachineKind::Unknown,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_host_facts_to_kind() {
        use MachineKind::{Cloud, Imac, Laptop, Mini, Pi, Server, Studio, Tower, Unknown};
        let mac = |n| KindInputs {
            mac_name: Some(n),
            ..Default::default()
        };
        let chassis = |c| KindInputs {
            chassis_type: Some(c),
            ..Default::default()
        };
        let virt = |v| KindInputs {
            virt: Some(v),
            chassis_type: Some(3),
            ..Default::default()
        };
        let mut table = vec![
            (mac("Mac mini"), Mini),
            (mac("Mac Studio"), Studio),
            (mac("MacBook Pro"), Laptop),
            (mac("MacBook Air"), Laptop),
            (mac("iMac"), Imac),
            (mac("iMac Pro"), Imac),
            (mac("Mac Pro"), Tower),
            (mac("Mac"), Unknown),
            (virt("kvm"), Cloud),
            (virt("wsl"), Unknown),
            (virt("none"), Tower),
            (
                KindInputs {
                    device_tree_model: Some("Raspberry Pi 5 Model B Rev 1.0"),
                    virt: Some("kvm"),
                    ..Default::default()
                },
                Pi,
            ),
            (KindInputs::default(), Unknown),
        ];
        for (codes, kind) in [
            (&[8, 9, 10, 14, 31, 32][..], Laptop),
            (&[3, 4, 5, 6, 7, 15, 16][..], Tower),
            (&[13][..], Imac),
            (&[35, 36][..], Mini),
            (&[17, 23, 28, 29][..], Server),
            (&[1, 2, 11, 30][..], Unknown),
        ] {
            table.extend(codes.iter().map(|&c| (chassis(c), kind)));
        }
        for (i, (inputs, want)) in table.into_iter().enumerate() {
            assert_eq!(map_kind(inputs), want, "row {i}");
        }
    }
}
