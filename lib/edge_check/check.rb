require "json"
require "net/http"
require "openssl"
require "uri"
require_relative "catalogue"
require_relative "../../config/required_environment"

# Threat model SR-03 seen from outside (design §9.2's M3 list, M3-6): a
# deployed host is asked, through its proxy and Thruster, for a page of each
# kind and for every answer of the catalogue one request can reach, and each
# answer is read for the set the application writes on every answer (the
# policy, nosniff, the frame, referrer and permissions headers, HSTS over
# HTTPS, no X-Runtime), and for noindex: on every answer of a rehearsal
# host's name, on none of the public name's but the trace page's own (design
# §8, M3-6b). It shows what kamal-proxy or Thruster add, remove or
# answer by themselves, which no test inside the process can see; the
# proxy's own answers are read for their accepted shape instead. Plain Ruby,
# no Rails: bin/edge-check runs it from the development account against a
# rehearsal host, never in the operator account (SR-38).
module EdgeCheck
  # The headers every answer the application writes carries (SR-03).
  SET = %w[content-security-policy x-content-type-options x-frame-options referrer-policy permissions-policy].freeze
  # What no answer may say: how long the server took.
  NEVER = %w[x-runtime].freeze
  # The trace page passes no referrer on and is never indexed, since its link
  # is a credential (SR-11): the headers an answer writes itself, on every
  # name.
  OWN = { "a trace's page" => { "referrer-policy" => "no-referrer", "x-robots-tag" => "noindex, nofollow" } }.freeze
  # A marker in a path, which no page of the proxy's may give back.
  MARKER = "edge-check-marker".freeze

  Probe = Data.define(:label, :method, :path, :headers, :body, :status, :scheme, :kind) do
    def self.app(label, path, status, method: "GET", headers: {}, body: nil, kind: :app)
      new(label:, method:, path:, headers:, body:, status:, scheme: "https", kind:)
    end
  end
  Answer = Data.define(:status, :headers, :body)

  WEBSOCKET = { "Upgrade" => "websocket", "Connection" => "Upgrade" }.freeze

  def self.probes(host)
    origin = { "Origin" => "https://#{host}", "Content-Type" => "application/json" }
    [
      Probe.app("the health check", "/up", 200),
      Probe.app("the landing", "/", 200),
      Probe.app("the chat's page", "/chat", 200),
      Probe.app("the privacy page", "/privacy", 200),
      Probe.app("a trace's page", "/trace", 200),
      Probe.app("the API without a session", "/api/conversations/current", 401),
      Probe.app("a session asked for without Turnstile's token", "/api/session", 403, method: "POST", headers: origin, body: "{}"),
      Probe.app("an unknown path", "/no-such-page", 404),
      Probe.app("a route's constraint not met", "/trace/abc", 404),
      Probe.app("a static file", "/favicon.ico", 200),
      Probe.app("robots.txt", "/robots.txt", 200),
      Probe.app("a body over 16 KB", "/api/messages", 413, method: "POST", headers: origin, body: "x" * 20_000),
      Probe.app("the cable's handshake of another version", "/cable", 426,
                headers: WEBSOCKET.merge("Origin" => "https://#{host}", "Sec-WebSocket-Version" => "12")),
      Probe.app("the cable's handshake without a key", "/cable", 400,
                headers: WEBSOCKET.merge("Origin" => "https://#{host}", "Sec-WebSocket-Version" => "13")),
      Probe.new(label: "the proxy's redirect to HTTPS", method: "GET", path: "/#{MARKER}", headers: {}, body: nil,
                status: EDGE.fetch("the proxy's redirect to HTTPS"), scheme: "http", kind: :redirect),
      Probe.new(label: "the proxy's page for a host it does not serve", method: "GET", path: "/#{MARKER}?q=#{MARKER}",
                headers: { "Host" => "elsewhere.example" }, body: nil,
                status: EDGE.fetch("the proxy's page for a host it does not serve"), scheme: "https", kind: :proxy_page)
    ]
  end

  # The catalogue's labels a probe asks of the application by that name.
  def self.asked(host) = probes(host).map(&:label) & CATALOGUE.keys

  class Check
    # The edge's limit on a source's requests without a session (FR-14's 60
    # in a minute, threat model SR-01) counts a window from its first
    # request, so a window opened before the limit's requests (by the check's
    # own request without a session, or a run stopped partway and asked
    # again within the minute) may close among them. Twice its 60 are asked:
    # wherever that window closes, the old one takes at most 60 without
    # refusing and the new one gets the 61 it needs, as long as they all fall
    # within a minute, in which a window closes at most once (review finding
    # C1 of pull request #91). When the limit holds, the 429 comes after
    # about seventy. Its minute in seconds.
    LIMIT_TRIES = 120
    LIMIT_PERIOD = 60
    # How many of them are in flight at once. One after another, seventy
    # spread over some eighty seconds from the development account on
    # 2026-12-14, about 1.17 s each, and no sixty-one fell in one minute.
    LIMIT_WORKERS = 10

    def initialize(origin, out: $stdout, requester: nil, clock: -> { Process.clock_gettime(Process::CLOCK_MONOTONIC) })
      uri = origin_of(origin)
      @host = uri.host
      @public_name = @host.casecmp?(Balcao::RequiredEnvironment::PUBLIC_HOST)
      @out = out
      @requester = requester || method(:request)
      @clock = clock
      @failures = []
      @inconclusive = []
    end

    # Asks every probe, then the edge's limit, and answers whether all held.
    def run
      answers = EdgeCheck.probes(@host).to_h { |probe| [ probe, @requester.call(@host, probe) ] }
      policy = answers.find { |probe, _| probe.label == "the health check" }&.last&.headers&.fetch("content-security-policy", nil)
      answers.each { |probe, answer| judge(probe, answer, policy) }
      judge_limit(policy)
      INSIDE_ONLY.each { |label| @out.puts "-    #{label}: inside only (spec/requests/response_headers_spec.rb)" }
      ACCEPTED.each { |label| @out.puts "-    #{label}: accepted without the set, not asked (threat model SR-03)" }
      extras(answers)
      tally = { "failed" => @failures.size, "inconclusive" => @inconclusive.size }.select { |_, count| count.positive? }
      @out.puts(tally.empty? ? "edge-check: every answer held" : "edge-check: #{tally.map { |word, count| "#{count} #{word}" }.join(", ")}")
      tally.empty?
    end

    private

    # The host of an https origin with nothing the check would drop: no port,
    # user, path, query or fragment (review finding C9 of pull request #67).
    def origin_of(origin)
      uri = URI(origin)
      plain = uri.is_a?(URI::HTTPS) && uri.host.to_s != "" && uri.port == uri.default_port && !origin.match?(/:\d+\z/) &&
              uri.userinfo.nil? && uri.path.to_s.delete("/").empty? && uri.query.nil? && uri.fragment.nil?
      raise ArgumentError, "give the host's https origin, as https://ensaio.rafasouza.dev.br" unless plain

      uri
    rescue URI::InvalidURIError
      raise ArgumentError, "give the host's https origin, as https://ensaio.rafasouza.dev.br"
    end

    def judge(probe, answer, policy)
      problems = []
      problems << "status #{answer.status}, not #{probe.status}" unless answer.status == probe.status
      problems.concat(
        case probe.kind
        when :app then set_problems(probe, answer, policy)
        when :redirect then redirect_problems(probe, answer)
        else proxy_page_problems(answer)
        end
      )
      report(probe.label, answer.status, problems)
    end

    def set_problems(probe, answer, policy)
      headers = answer.headers
      problems = (SET - headers.keys).map { |name| "no #{name}" }
      problems << "a policy other than /up's" if policy.nil? || (headers.key?("content-security-policy") && headers["content-security-policy"] != policy)
      problems << "no nosniff" if headers.key?("x-content-type-options") && headers["x-content-type-options"] != "nosniff"
      problems << "no strict-transport-security" unless headers.key?("strict-transport-security")
      problems.concat((NEVER & headers.keys).map { |name| "#{name} says too much" })
      own = OWN.fetch(probe.label, {})
      own.each { |name, value| problems << "#{name} not #{value}" unless headers[name] == value }
      problems.concat(noindex_problems(headers)) unless own.key?("x-robots-tag")
      problems
    end

    # A rehearsal host's every answer says noindex; the public name's never
    # say anything of the kind ("none" is noindex, nofollow).
    def noindex_problems(headers)
      robots = headers["x-robots-tag"]
      return robots ? [ "x-robots-tag #{robots.inspect} on the public name" ] : [] if @public_name

      robots.to_s.downcase.split(",").map(&:strip).intersect?(%w[noindex none]) ? [] : [ "no x-robots-tag noindex" ]
    end

    def redirect_problems(probe, answer)
      location = answer.headers["location"]
      location == "https://#{@host}#{probe.path}" ? [] : [ "location #{location.inspect}, not the same path over HTTPS" ]
    end

    def proxy_page_problems(answer)
      answer.body.to_s.include?(MARKER) ? [ "the page gives back the request's path or query" ] : []
    end

    # The limit's requests go LIMIT_WORKERS at a time, and no new one once
    # the edge refused. A 429 is judged for the set; none is a failure when
    # they took less than the limit's minute, and inconclusive otherwise,
    # since its window may have closed more than once among them.
    def judge_limit(policy)
      probe = Probe.app("a request past the edge's limit", "/api/conversations/current", CATALOGUE.fetch("a request past the edge's limit"))
      started = @clock.call
      refused, last = ask_limit(probe)
      if refused
        report(probe.label, refused.status, set_problems(probe, refused, policy))
      elsif (elapsed = @clock.call - started) >= LIMIT_PERIOD
        @inconclusive << probe.label
        @out.puts "INCONCLUSIVE #{probe.label}: no 429 in #{LIMIT_TRIES} requests, but they took #{elapsed.round} s, " \
                  "the limit's minute or more, so its window may have closed more than once among them"
      else
        report(probe.label, last.status, [ "no 429 in #{LIMIT_TRIES} requests" ])
      end
    end

    # The edge's first refusal, if any, and the last answer. A request that
    # raises empties the queue, so no other is sent, and ends the check as
    # one asked in a row would, unless the edge refused one of those already
    # in flight: then the limit was seen, and the error is moot (review
    # finding C2 of pull request #91).
    def ask_limit(probe)
      queue = Queue.new
      LIMIT_TRIES.times { queue << probe }
      queue.close
      lock = Mutex.new
      refused = last = nil
      errors = []
      Array.new(LIMIT_WORKERS) do
        Thread.new do
          Thread.current.report_on_exception = false
          while lock.synchronize { refused.nil? } && (asked = queue.pop)
            answer = @requester.call(@host, asked)
            lock.synchronize do
              last = answer
              refused ||= answer if answer.status == asked.status
            end
          end
        rescue StandardError => e
          queue.clear
          lock.synchronize { errors << e }
        end
      end.each(&:join)
      raise errors.first if refused.nil? && errors.any?

      [ refused, last ]
    end

    def report(label, status, problems)
      if problems.empty?
        @out.puts "ok   #{label}: #{status}"
      else
        @failures << label
        @out.puts "FAIL #{label}: #{problems.join("; ")}"
      end
    end

    # The headers past the application's set on each kind of answer: what the
    # proxy and Thruster add, for the person running the check to read.
    def extras(answers)
      names = answers.select { |probe, _| probe.kind == :app }.values.flat_map { |answer| answer.headers.keys }.uniq.sort
      @out.puts "headers on the application's answers, beside the set: #{(names - SET).join(", ")}"
    end

    def request(host, probe)
      uri = URI("#{probe.scheme}://#{host}#{probe.path}")
      http = Net::HTTP.new(host, uri.port)
      http.use_ssl = probe.scheme == "https"
      http.open_timeout = http.read_timeout = 10
      request = Net::HTTPGenericRequest.new(probe.method, !probe.body.nil?, true, uri.request_uri, probe.headers)
      request.body = probe.body if probe.body
      response = http.start { |connection| connection.request(request) }
      Answer.new(status: response.code.to_i, headers: response.each_header.to_h, body: response.body)
    end
  end
end
