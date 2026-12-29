//! A server-driven Telnet client. Only application data goes to xterm. Replies
//! are already wire-encoded and must bypass the outbound input encoder.

const SE: u8 = 240;
const SB: u8 = 250;
const WILL: u8 = 251;
const WONT: u8 = 252;
const DO: u8 = 253;
const DONT: u8 = 254;
const IAC: u8 = 255;

const BINARY: u8 = 0;
const ECHO: u8 = 1;
const SGA: u8 = 3;
const TTYPE: u8 = 24;
const NAWS: u8 = 31;
const IS: u8 = 0;
const SEND: u8 = 1;

#[derive(Default)]
enum State {
    #[default]
    Data,
    Command,
    Option(u8),
    Subnegotiation,
    Subcommand,
}

#[derive(Default)]
pub(super) struct Telnet {
    state: State,
    subnegotiation: Vec<u8>,
    after_cr: bool,
    binary_in: bool,
    binary_out: bool,
    remote_echo: bool,
    remote_sga: bool,
    local_sga: bool,
    terminal_type: bool,
    naws: bool,
    size: Option<(u16, u16)>,
}

impl Telnet {
    /// Decode a TCP chunk. IAC sequences and NVT CR NUL pairs can straddle reads.
    pub(super) fn receive(&mut self, bytes: &[u8]) -> (Vec<u8>, Vec<u8>) {
        let mut data = Vec::with_capacity(bytes.len());
        let mut reply = Vec::new();
        for &byte in bytes {
            self.state = match self.state {
                State::Data if byte == IAC => State::Command,
                State::Data => {
                    if !(self.after_cr && byte == 0) {
                        data.push(byte);
                    }
                    self.after_cr = !self.binary_in && byte == b'\r';
                    State::Data
                }
                State::Command => match byte {
                    IAC => {
                        data.push(IAC);
                        self.after_cr = false;
                        State::Data
                    }
                    WILL | WONT | DO | DONT => State::Option(byte),
                    SB => {
                        self.subnegotiation.clear();
                        State::Subnegotiation
                    }
                    _ => State::Data,
                },
                State::Option(verb) => {
                    self.negotiate(verb, byte, &mut reply);
                    State::Data
                }
                State::Subnegotiation if byte == IAC => State::Subcommand,
                State::Subcommand if byte == SE => {
                    if self.terminal_type && self.subnegotiation == [TTYPE, SEND] {
                        reply.extend([IAC, SB, TTYPE, IS]);
                        reply.extend(b"xterm-256color");
                        reply.extend([IAC, SE]);
                    }
                    State::Data
                }
                State::Subnegotiation | State::Subcommand => {
                    // Only TTYPE SEND is supported. A third byte disqualifies
                    // the request, so never buffer the rest of an unbounded SB.
                    if self.subnegotiation.len() < 3 {
                        self.subnegotiation.push(byte);
                    }
                    State::Subnegotiation
                }
            };
        }
        (data, reply)
    }

    fn negotiate(&mut self, verb: u8, option: u8, reply: &mut Vec<u8>) {
        let remote = matches!(verb, WILL | WONT);
        let enable = matches!(verb, WILL | DO);
        let (accept, reject) = if remote { (DO, DONT) } else { (WILL, WONT) };
        let enabled = match (remote, option) {
            (true, BINARY) => &mut self.binary_in,
            (false, BINARY) => &mut self.binary_out,
            (true, ECHO) => &mut self.remote_echo,
            (true, SGA) => &mut self.remote_sga,
            (false, SGA) => &mut self.local_sga,
            (false, TTYPE) => &mut self.terminal_type,
            (false, NAWS) => &mut self.naws,
            _ => {
                if enable {
                    reply.extend([IAC, reject, option]);
                }
                return;
            }
        };
        // RFC 854: acknowledging an already active option causes reply loops.
        if *enabled == enable {
            return;
        }
        *enabled = enable;
        reply.extend([IAC, if enable { accept } else { reject }, option]);
        if enable && option == NAWS {
            self.write_size(reply);
        }
    }

    pub(super) fn encode(&self, bytes: &[u8]) -> Vec<u8> {
        let mut wire = Vec::with_capacity(bytes.len());
        for (index, &byte) in bytes.iter().enumerate() {
            wire.push(byte);
            if byte == IAC {
                wire.push(IAC);
            } else if !self.binary_out
                && byte == b'\r'
                && !matches!(bytes.get(index + 1), Some(b'\n' | 0))
            {
                // xterm emits a single CR for Enter. Preserve existing CR LF
                // and CR NUL pairs from pasted text.
                wire.push(b'\n');
            }
        }
        wire
    }

    pub(super) fn resize(&mut self, cols: u16, rows: u16) -> Vec<u8> {
        let mut wire = Vec::new();
        if self.size.replace((cols, rows)) != Some((cols, rows)) && self.naws {
            self.write_size(&mut wire);
        }
        wire
    }

    fn write_size(&self, reply: &mut Vec<u8>) {
        let (cols, rows) = self.size.unwrap_or((80, 24));
        reply.extend([IAC, SB, NAWS]);
        for byte in cols.to_be_bytes().into_iter().chain(rows.to_be_bytes()) {
            reply.push(byte);
            if byte == IAC {
                reply.push(IAC);
            }
        }
        reply.extend([IAC, SE]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fragmented_login_negotiation_keeps_commands_out_of_terminal() {
        let mut telnet = Telnet::default();
        let mut data = Vec::new();
        let mut reply = Vec::new();
        let input = [
            b'a', IAC, WILL, ECHO, IAC, DO, SGA, IAC, WILL, SGA, IAC, DO, TTYPE, IAC, SB, TTYPE,
            SEND, IAC, SE, IAC, IAC, b'\r', 0, b'b', b'\r', b'\n',
        ];
        for byte in input {
            let (text, response) = telnet.receive(&[byte]);
            data.extend(text);
            reply.extend(response);
        }
        assert_eq!(data, b"a\xff\rb\r\n");
        let mut expected = vec![
            IAC, DO, ECHO, IAC, WILL, SGA, IAC, DO, SGA, IAC, WILL, TTYPE, IAC, SB, TTYPE, IS,
        ];
        expected.extend(b"xterm-256color");
        expected.extend([IAC, SE]);
        assert_eq!(reply, expected);
    }

    #[test]
    fn rejects_unknown_options_and_avoids_negotiation_loops() {
        let mut telnet = Telnet::default();
        let (_, reply) = telnet.receive(&[
            IAC, WILL, 99, IAC, DO, ECHO, IAC, WONT, 99, IAC, DONT, ECHO, IAC, WILL, ECHO, IAC,
            WILL, ECHO, IAC, WONT, ECHO, IAC, WONT, ECHO,
        ]);
        assert_eq!(
            reply,
            [IAC, DONT, 99, IAC, WONT, ECHO, IAC, DO, ECHO, IAC, DONT, ECHO]
        );
    }

    #[test]
    fn binary_negotiation_is_directional_and_still_quotes_iac() {
        let mut telnet = Telnet::default();
        assert_eq!(
            telnet.encode(b"abc\r\r\n\r\0\xff"),
            b"abc\r\n\r\n\r\0\xff\xff"
        );
        assert_eq!(
            telnet.receive(&[IAC, WILL, BINARY, b'\r', 0]),
            (vec![b'\r', 0], vec![IAC, DO, BINARY])
        );
        assert_eq!(telnet.encode(b"\r"), b"\r\n");
        assert_eq!(telnet.receive(&[IAC, DO, BINARY]).1, [IAC, WILL, BINARY]);
        assert_eq!(telnet.encode(b"\r\xff"), b"\r\xff\xff");
        assert_eq!(telnet.receive(&[IAC, DONT, BINARY]).1, [IAC, WONT, BINARY]);
        assert_eq!(telnet.encode(b"\r"), b"\r\n");
    }

    #[test]
    fn reports_size_only_when_requested_and_escapes_dimensions() {
        let mut telnet = Telnet::default();
        assert!(telnet.resize(255, 24).is_empty());
        assert_eq!(
            telnet.receive(&[IAC, DO, NAWS]).1,
            [IAC, WILL, NAWS, IAC, SB, NAWS, 0, IAC, IAC, 0, 24, IAC, SE]
        );
        assert!(telnet.resize(255, 24).is_empty());
        assert_eq!(
            telnet.resize(300, 40),
            [IAC, SB, NAWS, 1, 44, 0, 40, IAC, SE]
        );
        assert_eq!(telnet.receive(&[IAC, DONT, NAWS]).1, [IAC, WONT, NAWS]);
        assert!(telnet.resize(100, 32).is_empty());
    }

    #[test]
    fn discards_unknown_or_oversized_subnegotiations_until_unescaped_se() {
        let mut telnet = Telnet::default();
        telnet.receive(&[IAC, DO, TTYPE, IAC, SB, TTYPE, SEND]);
        assert_eq!(telnet.receive(&[42; 65_536]), (vec![], vec![]));
        assert_eq!(telnet.subnegotiation.len(), 3);
        assert_eq!(
            telnet.receive(&[IAC, IAC, SE, b'x', IAC, SE, b'y']),
            (vec![b'y'], vec![])
        );
    }
}
