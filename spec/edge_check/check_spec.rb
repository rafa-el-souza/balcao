require "rails_helper"
require_relative "../../lib/edge_check/check"

# Threat model SR-03 seen from outside (design §9.2's M3 list, M3-6):
# bin/edge-check asks a deployed host for the catalogue of
# spec/requests/response_headers_spec.rb through its proxy. Here its reading
# of the answers, with a stand-in for the network.
RSpec.describe "SR-03 bin/edge-check reads a deployed host's answers from outside" do
  let(:host) { "ensaio.example" }
  let(:policy) { "default-src 'self'; frame-ancestors 'none'" }
  # A rehearsal host says noindex on every answer, the public name nowhere
  # but the trace's page, whose own is noindex, nofollow (design §8, M3-6b).
  let(:noindex) { host == Balcao::RequiredEnvironment::PUBLIC_HOST ? {} : { "x-robots-tag" => "noindex" } }
  let(:set) do
    { "content-security-policy" => policy, "x-content-type-options" => "nosniff", "x-frame-options" => "SAMEORIGIN",
      "referrer-policy" => "strict-origin-when-cross-origin", "permissions-policy" => "camera=()",
      "strict-transport-security" => "max-age=63072000; includeSubDomains", "x-cache" => "miss" }.merge(noindex)
  end
  let(:trace) { set.merge("referrer-policy" => "no-referrer", "x-robots-tag" => "noindex, nofollow") }
  let(:out) { StringIO.new }
  let(:asked) { [] }
  let(:overrides) { {} }
  let(:limit_after) { 3 }

  # Answers as the demo answered from outside on 2026-11-21: the
  # application's answers with the set, the proxy's own without it.
  def answer_for(probe)
    asked << probe.label
    return overrides.fetch(probe.label).call(probe) if overrides.key?(probe.label)

    case probe.kind
    when :redirect
      EdgeCheck::Answer.new(status: 301, headers: { "location" => "https://#{host}#{probe.path}" }, body: "")
    when :proxy_page
      EdgeCheck::Answer.new(status: 404, headers: { "content-type" => "text/html" }, body: "<title>404 — Not Found</title>")
    else
      if probe.label == "a request past the edge's limit"
        status = asked.count(probe.label) > limit_after ? 429 : 401
        EdgeCheck::Answer.new(status:, headers: set, body: "")
      else
        headers = probe.label == "a trace's page" ? trace : set
        EdgeCheck::Answer.new(status: probe.status, headers:, body: "")
      end
    end
  end

  def check(**options) = EdgeCheck::Check.new("https://#{host}", out:, requester: ->(_host, probe) { answer_for(probe) }, **options)
  def run = check.run

  it "passes a host whose every answer holds, asking the proxy's own two answers and the edge's limit" do
    expect(run).to be true
    expect(out.string).to include("edge-check: every answer held", "ok   the proxy's redirect to HTTPS: 301",
                                  "ok   a request past the edge's limit: 429", "inside only",
                                  "beside the set: strict-transport-security, x-cache, x-robots-tag")
    expect(asked).to include("the proxy's page for a host it does not serve", "a body over 16 KB", "robots.txt", "a static file")
  end

  it "asks robots.txt, a route's answer since M3-6b, and a static file of public/, the icon" do
    paths = EdgeCheck.probes(host).to_h { |probe| [ probe.label, probe.path ] }

    expect(paths).to include("robots.txt" => "/robots.txt", "a static file" => "/favicon.ico")
  end

  context "on a rehearsal host's name" do
    it "fails an answer that does not say noindex, and the trace's page without its own noindex, nofollow" do
      overrides["robots.txt"] = ->(_) { EdgeCheck::Answer.new(status: 200, headers: set.except("x-robots-tag"), body: "") }
      overrides["the API without a session"] = ->(_) { EdgeCheck::Answer.new(status: 401, headers: set.merge("x-robots-tag" => "none-of-it"), body: "") }
      overrides["a trace's page"] = ->(_) { EdgeCheck::Answer.new(status: 200, headers: trace.merge("x-robots-tag" => "noindex"), body: "") }

      expect(run).to be false
      expect(out.string).to include("FAIL robots.txt: no x-robots-tag noindex", "FAIL the API without a session: no x-robots-tag noindex",
                                    "FAIL a trace's page: x-robots-tag not noindex, nofollow", "edge-check: 3 failed")
    end
  end

  context "on the public name" do
    let(:host) { Balcao::RequiredEnvironment::PUBLIC_HOST }

    it "passes answers that say noindex nowhere but the trace's page" do
      expect(run).to be true
      expect(out.string).to include("edge-check: every answer held", "ok   a trace's page: 200")
    end

    it "fails an answer that says noindex, whatever its case" do
      overrides["the landing"] = ->(_) { EdgeCheck::Answer.new(status: 200, headers: set.merge("x-robots-tag" => "NoIndex"), body: "") }
      overrides["a static file"] = ->(_) { EdgeCheck::Answer.new(status: 200, headers: set.merge("x-robots-tag" => "none"), body: "") }

      expect(run).to be false
      expect(out.string).to include("FAIL the landing: x-robots-tag \"NoIndex\" on the public name",
                                    "FAIL a static file: x-robots-tag \"none\" on the public name", "edge-check: 2 failed")
    end
  end

  it "asks from outside every answer of the catalogue but the two only the inside spec reaches, and another host, which the proxy answers" do
    reachable = EdgeCheck::CATALOGUE.keys - EdgeCheck::INSIDE_ONLY - [ "another host" ]

    expect(EdgeCheck.asked(host) + [ "a request past the edge's limit" ]).to match_array(reachable)
  end

  it "fails an answer of the application without a header of the set, or with another policy, or with X-Runtime" do
    overrides["an unknown path"] = ->(_) { EdgeCheck::Answer.new(status: 404, headers: set.except("x-frame-options"), body: "") }
    overrides["a static file"] = ->(_) { EdgeCheck::Answer.new(status: 200, headers: set.merge("content-security-policy" => "default-src *"), body: "") }
    overrides["the landing"] = ->(_) { EdgeCheck::Answer.new(status: 200, headers: set.merge("x-runtime" => "0.01"), body: "") }

    expect(run).to be false
    expect(out.string).to include("FAIL an unknown path: no x-frame-options", "FAIL a static file: a policy other than /up's",
                                  "FAIL the landing: x-runtime says too much", "edge-check: 3 failed")
  end

  it "fails the trace's page when it passes a referrer on" do
    overrides["a trace's page"] = ->(_) { EdgeCheck::Answer.new(status: 200, headers: trace.merge("referrer-policy" => set["referrer-policy"]), body: "") }

    expect(run).to be false
    expect(out.string).to include("FAIL a trace's page: referrer-policy not no-referrer")
  end

  it "fails an answer over HTTPS without HSTS, and a status other than the catalogue's" do
    overrides["a body over 16 KB"] = ->(_) { EdgeCheck::Answer.new(status: 400, headers: set, body: "") }
    overrides["the chat's page"] = ->(_) { EdgeCheck::Answer.new(status: 200, headers: set.except("strict-transport-security"), body: "") }

    expect(run).to be false
    expect(out.string).to include("FAIL a body over 16 KB: status 400, not 413", "FAIL the chat's page: no strict-transport-security")
  end

  it "fails the proxy's redirect to another place and its page when it gives the request back" do
    overrides["the proxy's redirect to HTTPS"] = ->(_) { EdgeCheck::Answer.new(status: 301, headers: { "location" => "https://#{host}/" }, body: "") }
    overrides["the proxy's page for a host it does not serve"] =
      ->(probe) { EdgeCheck::Answer.new(status: 404, headers: {}, body: "no page at #{probe.path}") }

    expect(run).to be false
    expect(out.string).to include("FAIL the proxy's redirect to HTTPS: location", "FAIL the proxy's page for a host it does not serve: the page gives back")
  end

  it "fails when the edge never refuses a request past its limit" do
    overrides["a request past the edge's limit"] = ->(_) { EdgeCheck::Answer.new(status: 401, headers: set, body: "") }

    expect(run).to be false
    expect(out.string).to include("FAIL a request past the edge's limit: no 429 in 120 requests")
  end

  # SR-01 from outside. Against production on 2026-12-14 each request took
  # about 1.17 s from the development account, so seventy in a row spread
  # over some eighty seconds, no sixty-one fell in one of the limit's
  # minutes, and the check failed a limit that held: the same seventy at
  # once got sixty 401s and ten 429s. The stand-in holds each request until
  # the check has as many in flight as it sends at once, or a second passes.
  it "SR-01: asks past the edge's limit with its requests in flight together, so a slow link still fits 61 in the limit's minute" do
    workers = EdgeCheck::Check::LIMIT_WORKERS
    lock = Mutex.new
    together = ConditionVariable.new
    sent = in_flight = most = 0
    until_at = Process.clock_gettime(Process::CLOCK_MONOTONIC) + 1
    overrides["a request past the edge's limit"] = lambda do |_|
      lock.synchronize do
        number = sent += 1
        in_flight += 1
        most = [ most, in_flight ].max
        together.broadcast
        together.wait(lock, 0.05) while most < workers && Process.clock_gettime(Process::CLOCK_MONOTONIC) < until_at
        in_flight -= 1
        EdgeCheck::Answer.new(status: number > 60 ? 429 : 401, headers: set, body: "")
      end
    end

    expect(run).to be true
    expect(most).to eq(workers)
    expect(out.string).to include("ok   a request past the edge's limit: 429", "edge-check: every answer held")
  end

  it "SR-01: stops asking past the edge's limit once it refused, but for the requests already in flight" do
    expect(run).to be true
    expect(asked.count("a request past the edge's limit")).to be <= limit_after + EdgeCheck::Check::LIMIT_WORKERS
  end

  # Review finding C1 of pull request #91: the limit counts a minute from a
  # window's first request, and a window opened before the limit's requests
  # (by the check's own request without a session, or a run stopped partway
  # and asked again within the minute) may close among them. The worst place
  # for it: the old window takes all it can without refusing, up to its 60,
  # and the new one still needs 61.
  it "SR-01: sees the edge refuse when a window opened before the limit's requests closes among them, wherever it closes" do
    count = 0
    calls = 0
    lock = Mutex.new
    overrides["the API without a session"] = lambda do |_|
      lock.synchronize { count += 1 }
      EdgeCheck::Answer.new(status: 401, headers: set, body: "")
    end
    overrides["a request past the edge's limit"] = lambda do |_|
      lock.synchronize do
        count = 0 if (calls += 1) == 60
        count += 1
        EdgeCheck::Answer.new(status: count > 60 ? 429 : 401, headers: set, body: "")
      end
    end

    expect(run).to be true
    expect(out.string).to include("ok   a request past the edge's limit: 429")
  end

  # Within less than a minute a window closes at most once, so the limit's
  # requests reach past it in one of two; when they took a minute or more,
  # no 429 proves nothing.
  it "SR-01: says inconclusive, not failed, when the edge never refused and its requests took the limit's minute or more" do
    now = 0
    lock = Mutex.new
    overrides["a request past the edge's limit"] = lambda do |_|
      lock.synchronize { now += 1 }
      EdgeCheck::Answer.new(status: 401, headers: set, body: "")
    end

    expect(check(clock: -> { lock.synchronize { now } }).run).to be false
    expect(out.string).to include("INCONCLUSIVE a request past the edge's limit: no 429 in 120 requests, but they took 120 s",
                                  "edge-check: 1 inconclusive")
    expect(out.string).not_to include("FAIL", "every answer held")
  end

  it "SR-01: ends the check on a request past the edge's limit that raises, asking no more of them" do
    raised = false
    lock = Mutex.new
    overrides["a request past the edge's limit"] = lambda do |_|
      raise Net::OpenTimeout, "execution expired" unless lock.synchronize { raised.tap { raised = true } }

      EdgeCheck::Answer.new(status: 401, headers: set, body: "")
    end

    expect { run }.to raise_error(Net::OpenTimeout)
    expect(asked.count("a request past the edge's limit")).to be <= EdgeCheck::Check::LIMIT_WORKERS
  end

  # Review finding C2 of pull request #91: a request still in flight that
  # raised after the edge refused ended the check with no summary, though
  # the limit was seen to hold; asked one after another, it was never sent.
  it "SR-01: judges the edge's refusal when a request still in flight raises after it" do
    workers = EdgeCheck::Check::LIMIT_WORKERS
    calls = 0
    lock = Mutex.new
    together = ConditionVariable.new
    until_at = Process.clock_gettime(Process::CLOCK_MONOTONIC) + 1
    overrides["a request past the edge's limit"] = lambda do |_|
      number = lock.synchronize do
        mine = calls += 1
        together.broadcast
        together.wait(lock, 0.05) while calls < workers && Process.clock_gettime(Process::CLOCK_MONOTONIC) < until_at
        mine
      end
      return EdgeCheck::Answer.new(status: 429, headers: set, body: "") if number == 1

      sleep 0.1
      raise Net::ReadTimeout
    end

    expect(run).to be true
    expect(out.string).to include("ok   a request past the edge's limit: 429", "edge-check: every answer held")
  end

  it "SR-01: asks past FR-14's limit on a source's requests without a session, by its numbers" do
    anonymous = EdgeLimits::LIMITS.fetch("ip/anonymous")

    expect(EdgeCheck::Check::LIMIT_TRIES).to eq(2 * anonymous.limit)
    expect(EdgeCheck::Check::LIMIT_PERIOD).to eq(anonymous.period.to_i)
  end

  # Review finding C9 of pull request #67: a part of the origin the check
  # would drop (a port, a user, a query) is refused, and so is an origin URI
  # cannot read, which bin/edge-check answers with its usage line.
  it "takes only a host's https origin, refusing what it would drop and what it cannot read" do
    [ "http://#{host}", "https://#{host}/chat", "https://#{host}:8443", "https://user@#{host}", "https://#{host}?q=1",
      "https://#{host}#top", "https:", "https://exa mple" ].each do |origin|
      expect { EdgeCheck::Check.new(origin) }.to raise_error(ArgumentError), origin
    end
  end
end
