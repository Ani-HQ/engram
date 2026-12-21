//! Independent, fixed v1 vectors for the Wave 1 shared codec.
use edith_relay::wire::{
    MAX_RELAY_CIPHERTEXT_BYTES, RelayClientMsg as Msg, RelayHeader, RelayWireError,
};

const HEADER: RelayHeader = RelayHeader {
    routing_id: [0xa5; 32],
    session_epoch: 0x0102_0304_0506_0708,
    seq: 0x1122_3344_5566_7788,
    flags: 0xff,
};

#[test]
fn fixed_little_endian_vectors() {
    let mut packet = vec![1, 0, 2, 0, 55, 0, 0, 0];
    packet.extend_from_slice(&[0xa5; 32]);
    packet.extend_from_slice(&[
        8, 7, 6, 5, 4, 3, 2, 1, 0x88, 0x77, 0x66, 0x55, 0x44, 0x33, 0x22, 0x11,
    ]);
    let mut resume = packet.clone();
    resume[2] = 3;
    resume[4] = 48;
    packet.extend_from_slice(&[255, 2, 0, 0, 0, 255, 0]);

    let cases = [
        (
            Msg::Auth {
                token: "abc".into(),
            },
            vec![1, 0, 1, 0, 7, 0, 0, 0, 3, 0, 0, 0, 97, 98, 99],
        ),
        (
            Msg::Packet {
                header: HEADER,
                ciphertext: vec![255, 0],
            },
            packet,
        ),
        (
            Msg::Resume {
                routing_id: HEADER.routing_id,
                session_epoch: HEADER.session_epoch,
                after_seq: HEADER.seq,
            },
            resume,
        ),
        (Msg::Ping, vec![1, 0, 4, 0, 0, 0, 0, 0]),
        (Msg::Pong, vec![1, 0, 5, 0, 0, 0, 0, 0]),
        (
            Msg::Error { code: 401 },
            vec![1, 0, 6, 0, 2, 0, 0, 0, 0x91, 1],
        ),
    ];
    for (msg, mut bytes) in cases {
        assert_eq!(msg.encode().unwrap(), bytes);
        assert_eq!(Msg::decode(&bytes), Ok(msg));
        for i in 0..bytes.len() {
            assert!(Msg::decode(&bytes[..i]).is_err());
        }
        bytes.push(0);
        assert!(Msg::decode(&bytes).is_err());
        bytes[4] += 1;
        assert!(Msg::decode(&bytes).is_err());
    }
}

#[test]
fn rejects_invalid_versions_lengths_and_blobs_before_allocation() {
    use RelayWireError::*;
    assert_eq!(Msg::decode(&[2, 0, 4, 0, 0, 0, 0, 0]), Err(InvalidVersion));
    assert_eq!(Msg::decode(&[1, 0, 255, 255, 0, 0, 0, 0]), Err(UnknownTag));
    assert_eq!(
        Msg::decode(&[1, 0, 1, 0, 255, 255, 255, 255]),
        Err(InvalidLength)
    );
    assert_eq!(
        Msg::decode(&[1, 0, 1, 0, 4, 0, 0, 0, 255, 255, 255, 255]),
        Err(InvalidLength)
    );
    assert_eq!(
        Msg::decode(&[1, 0, 1, 0, 5, 0, 0, 0, 1, 0, 0, 0, 255]),
        Err(InvalidUtf8)
    );
    let packet = |len| Msg::Packet {
        header: HEADER,
        ciphertext: vec![0x5a; len],
    };
    let max = packet(MAX_RELAY_CIPHERTEXT_BYTES);
    assert_eq!(Msg::decode(&max.encode().unwrap()), Ok(max));
    assert_eq!(
        packet(MAX_RELAY_CIPHERTEXT_BYTES + 1).encode(),
        Err(InvalidLength)
    );
    assert_eq!(packet(0).encode(), Err(InvalidLength));
}
