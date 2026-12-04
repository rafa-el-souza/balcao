require "rails_helper"
require "websocket/driver"

# Action Cable builds its WebSocket driver with no size limit, so
# websocket-driver's own applies: 64 MiB a message, buffered whole before
# anything reads it. The app gives the driver 16 KiB (ADR-0015, option A); a
# page's command is about a hundred bytes. Since websocket-driver 0.9.2 the
# limit also bounds what the driver holds, read or not: a frame's header and
# mask, up to 128 bytes of frames it already read, and what came behind it in
# the same read. So a message that fills its frame's 16 KiB passes on a
# connection that sent nothing before (16,376 bytes of text), one of 16,248
# bytes passes whatever came before it, and a message over 16 KiB, in one
# frame or in several, closes the socket (design §10's note of 2026-12-04;
# the review of pull request #80, C3).
RSpec.describe "SR-04 a cable message over 16 KiB closes the socket, the driver counting what it holds" do
  # The socket as the driver sees it: the handshake's env, and what it writes.
  let(:socket) do
    Struct.new(:env, :written) { def write(data) = written << data }
          .new(Rack::MockRequest.env_for("/cable", "HTTP_CONNECTION" => "Upgrade", "HTTP_UPGRADE" => "websocket",
                                                   "HTTP_SEC_WEBSOCKET_VERSION" => "13",
                                                   "HTTP_SEC_WEBSOCKET_KEY" => Base64.strict_encode64("the sample nonce")), +"".b)
  end

  # A client's text frame: masked, as RFC 6455 requires of a client.
  def frame(payload)
    mask = SecureRandom.random_bytes(4)
    header(payload.bytesize, mask) + WebSocket::Mask.mask(payload.b, mask)
  end

  def header(size, mask = SecureRandom.random_bytes(4), first: 0x81)
    length = if size < 126 then [ 0x80 | size ].pack("C")
    elsif size < 65_536 then [ 0x80 | 126, size ].pack("Cn")
    else [ 0x80 | 127, size ].pack("CQ>")
    end
    [ first ].pack("C") + length + mask
  end

  # A message's fragment: a text frame without FIN (0x01), or the
  # continuation that ends it (0x80).
  def fragment(payload, first)
    mask = SecureRandom.random_bytes(4)
    header(payload.bytesize, mask, first:) + WebSocket::Mask.mask(payload.b, mask)
  end

  # Opens the driver Action Cable would build, sends each payload as one frame
  # and answers what came of them.
  def drive(*payloads, frames: payloads.map { frame(_1) })
    driver = WebSocket::Driver.rack(socket, protocols: ActionCable::INTERNAL[:protocols])
    events = []
    driver.on(:message) { events << [ :message, _1.data.bytesize ] }
    driver.on(:close) { events << [ :close, _1.code ] }
    driver.start
    frames.each { driver.parse(_1) }
    events
  end

  it "passes a message whose frame is 16 KiB, its header and mask included, on a connection that sent nothing before" do
    expect(header(16_376).bytesize + 16_376).to eq 16 * 1024
    expect(drive("a" * 16_376)).to eq [ [ :message, 16_376 ] ]
  end

  it "closes with 1009 at a frame one byte over, and reads nothing after" do
    expect(drive("a" * 16_377, "a")).to eq [ [ :close, 1009 ] ]
  end

  # The 128 bytes of frames already read that the driver keeps (a command of
  # 122 bytes is a frame of 128) count against the next one.
  it "passes a message of 16,248 bytes whatever came before it, and counts what it already read" do
    expect(drive("a" * 122, "a" * 16_248)).to eq [ [ :message, 122 ], [ :message, 16_248 ] ]
    expect(drive("a" * 75, "a" * 16_376)).to eq [ [ :message, 75 ], [ :close, 1009 ] ]
  end

  it "closes with 1009 at a message over 16 KiB sent in two frames each under it" do
    frames = [ fragment("a" * 10_000, 0x01), fragment("a" * 10_000, 0x80) ]
    expect(drive(frames:)).to eq [ [ :close, 1009 ] ]
  end

  it "closes from the frame's header, before its payload arrives" do
    driver = WebSocket::Driver.rack(socket, protocols: ActionCable::INTERNAL[:protocols])
    closes = []
    driver.on(:close) { closes << _1.code }
    driver.start
    driver.parse(header(32 * 1024 * 1024))

    expect(closes).to eq [ 1009 ]
  end

  # Review finding C2 of pull request #23: websocket-driver answers a ping at
  # once, into Action Cable's write buffer, which has no bound when the client
  # does not read, and neither frame reaches the count of commands. A browser
  # sends neither: the cable's pings are messages of its own.
  [ [ "ping", 0x89 ], [ "pong", 0x8A ] ].each do |name, byte0|
    it "SR-40 fails the connection at a #{name} from the client, with 1008, and reads nothing after" do
      driver = WebSocket::Driver.rack(socket, protocols: ActionCable::INTERNAL[:protocols])
      events = []
      driver.on(:message) { events << :message }
      driver.on(:close) { events << [ :close, _1.code ] }
      driver.start
      mask = SecureRandom.random_bytes(4)

      driver.parse([ byte0, 0x80 ].pack("CC") + mask + frame("a command after it"))

      expect(events).to eq [ [ :close, 1008 ] ]
      expect(driver.state).to eq :closed
    end
  end

  it "keeps a smaller limit a caller asks for" do
    driver = WebSocket::Driver.rack(socket, max_length: 1024)
    closes = []
    driver.on(:close) { closes << _1.code }
    driver.start
    driver.parse(frame("a" * 1025))

    expect(closes).to eq [ 1009 ]
  end
end
