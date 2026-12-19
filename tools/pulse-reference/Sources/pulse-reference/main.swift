import Foundation
import PulseCore

// Usage: swift run pulse-reference <out.json>
// Generates Pulse's demo data (seed 42, 120 days) and records, for every day,
// the inputs plus what Pulse's own engines compute from them.

func ms(_ d: Date) -> Double { d.timeIntervalSince1970 * 1000 }
func opt(_ v: Double?) -> Any { v.map { $0 as Any } ?? NSNull() }

let days = DemoData.generate(daysBack: 120, seed: 42)
let keys = days.keys.sorted()
let config = StrainConfig(age: 30)

var strainByDay: [String: Double] = [:]
var strainOut: [String: Any] = [:]
for key in keys {
    let r = days[key]!
    let s = StrainEngine.dayStrain(record: r, restingHR: r.restingHR, config: config)
    strainByDay[key] = s.strain
    strainOut[key] = [
        "strain": s.strain, "rawLoad": s.rawLoad, "zoneMinutes": s.zoneMinutes,
        "restMinutes": s.restMinutes, "avgHR": opt(s.avgHR), "peakHR": opt(s.peakHR),
    ]
}

let sleep = SleepEngine.analyze(days: days, config: SleepEngineConfig(), strainByDay: strainByDay)
var sleepOut: [String: Any] = [:]
for (key, a) in sleep {
    var stages: [String: Double] = [:]
    for (k, v) in a.stageMinutes { stages[k.rawValue] = v }
    sleepOut[key] = [
        "sleptMinutes": a.sleptMinutes, "napMinutes": a.napMinutes, "needMinutes": a.needMinutes,
        "performance": a.performance, "debtAfterMinutes": a.debtAfterMinutes,
        "consistency": opt(a.consistency), "efficiency": opt(a.efficiency), "stageMinutes": stages,
        "hasData": a.hasData,
    ]
}

var recoveryOut: [String: Any] = [:]
for key in keys.suffix(60) {
    let history = keys.filter { $0 < key }.compactMap { days[$0] }
    guard let r = RecoveryEngine.compute(dateKey: key, today: days[key]!, history: history, sleepPerformance: sleep[key]?.performance) else { continue }
    recoveryOut[key] = [
        "score": r.score, "zone": r.zone.rawValue, "calibrating": r.calibrating,
        "components": r.components.map { ["key": $0.key, "score01": $0.score01, "weight": $0.weight] },
    ]
}

var workoutOut: [String: Any] = [:]
for key in keys.suffix(28) {
    let r = days[key]!
    for w in r.workouts {
        if let s = StrainEngine.workoutStrain(workout: w, daySamples: r.hrSamples, restingHR: r.restingHR, config: config) {
            workoutOut[key] = s
        }
    }
}

let window = keys.suffix(30).compactMap { days[$0] }
let ageInputs = AgeInputs(
    chronoAge: 30, sex: .male,
    vo2maxValues: window.compactMap { $0.vo2max },
    rmssdValues: window.compactMap { $0.hrvRmssd },
    restingHRValues: window.compactMap { $0.restingHR },
    sleepPerformances: keys.suffix(30).compactMap { k in sleep[k].flatMap { $0.hasData ? $0.performance : nil } },
    stepsValues: window.compactMap { $0.steps.map(Double.init) },
    validDayCount: window.filter { $0.hrvRmssd != nil || $0.restingHR != nil }.count
)
let age = AgeEngine.compute(dateKey: keys.last!, inputs: ageInputs, language: .en)
let ageOut: [String: Any] = [
    "pulseAge": opt(age.pulseAge), "fitnessAge": opt(age.fitnessAge), "vo2max": opt(age.vo2max),
    "components": age.components.map { ["key": $0.key, "deltaYears": $0.deltaYears] },
]

var inputs: [String: Any] = [:]
for key in keys {
    let r = days[key]!
    inputs[key] = [
        "hrvRmssd": opt(r.hrvRmssd), "restingHR": opt(r.restingHR), "respiratoryRate": opt(r.respiratoryRate),
        "spo2Avg": opt(r.spo2Avg), "spo2Min": opt(r.spo2Min), "bodyTemp": opt(r.bodyTemp), "vo2max": opt(r.vo2max),
        "steps": r.steps.map { $0 as Any } ?? NSNull(),
        "sleepSessions": r.sleepSessions.map { s in [
            "start": ms(s.start), "end": ms(s.end), "minutesAsleep": s.minutesAsleep, "minutesAwake": s.minutesAwake,
            "isMainSleep": s.isMainSleep,
            "stages": s.stages.map { ["stage": $0.stage.rawValue, "start": ms($0.start), "end": ms($0.end)] },
        ] },
        "workouts": r.workouts.map { ["start": ms($0.start), "end": ms($0.end), "averageHR": opt($0.averageHR), "name": $0.name] },
        "hrSamples": r.hrSamples.map { [ms($0.t), $0.bpm] },
    ]
}

let out: [String: Any] = [
    "pulseCommit": ProcessInfo.processInfo.environment["PULSE_COMMIT"] ?? "unknown",
    "timeZone": TimeZone.current.identifier,
    "inputs": inputs,
    "expected": ["strain": strainOut, "sleep": sleepOut, "recovery": recoveryOut, "workoutStrain": workoutOut, "age": ageOut],
]
let data = try JSONSerialization.data(withJSONObject: out, options: [.sortedKeys])
try data.write(to: URL(fileURLWithPath: CommandLine.arguments[1]))
print("Wrote \(keys.count) days, \(recoveryOut.count) recovery scores")
