import Foundation

/// This month's GitHub Actions usage for the account that owns the project's repository.
/// Hypervibe reads it from GitHub; the companion never asks GitHub itself.
/// GitHub exposes no budget or included allowance to read, so neither appears here.
public enum ActionsUsage: Equatable, Sendable {
    case reported(Report)
    /// Hypervibe could not read usage. Shown as its reason, never as zero.
    case unknown(reason: String)

    public struct Totals: Equatable, Sendable {
        public let minutes: Int
        /// The value of what was used, before the free allowance.
        public let usage: Double
        /// What GitHub will actually charge.
        public let billable: Double

        public init(minutes: Int, usage: Double, billable: Double) {
            self.minutes = minutes
            self.usage = usage
            self.billable = billable
        }
    }

    public struct Report: Equatable, Sendable {
        public let account: String
        public let currency: String
        /// Last day GitHub has reported, `YYYY-MM-DD`.
        public let through: String
        public let accountTotals: Totals
        public let projectTotals: Totals
        /// Whole-month estimates for the account; nil early in the month.
        public let projectedUsage: Double?
        public let projectedBillable: Double?

        public init(
            account: String,
            currency: String,
            through: String,
            accountTotals: Totals,
            projectTotals: Totals,
            projectedUsage: Double?,
            projectedBillable: Double?
        ) {
            self.account = account
            self.currency = currency
            self.through = through
            self.accountTotals = accountTotals
            self.projectTotals = projectTotals
            self.projectedUsage = projectedUsage
            self.projectedBillable = projectedBillable
        }
    }

    public struct Line: Equatable, Identifiable, Sendable {
        public let label: String
        public let value: String
        public var id: String { label }

        public init(label: String, value: String) {
            self.label = label
            self.value = value
        }
    }

    /// One line for the folded section.
    public var headline: String {
        switch self {
        case .reported(let report):
            "GitHub Actions \(Self.money(report.accountTotals.usage, report.currency)) so far"
        case .unknown:
            "GitHub Actions not available"
        }
    }

    public var lines: [Line] {
        guard case .reported(let report) = self else { return [] }
        let account = report.accountTotals
        var lines = [
            Line(
                label: "Used this month",
                value: "\(Self.money(account.usage, report.currency)) · \(Self.minutes(account.minutes))"
            ),
            Line(
                label: "Billed after the free allowance",
                value: Self.money(account.billable, report.currency)
            ),
        ]
        if let projected = report.projectedUsage {
            var value = Self.money(projected, report.currency)
            if let billable = report.projectedBillable {
                value += " · \(Self.money(billable, report.currency)) billed"
            }
            lines.append(Line(label: "On track for", value: value))
        } else {
            lines.append(Line(label: "On track for", value: "Too early in the month to say"))
        }
        lines.append(
            Line(
                label: "This project's share",
                value: "\(Self.money(report.projectTotals.usage, report.currency)) · \(Self.minutes(report.projectTotals.minutes))"
            )
        )
        return lines
    }

    /// Whose usage this is and how recent, e.g. "dave's account, through Dec 10".
    public var caption: String? {
        guard case .reported(let report) = self else { return nil }
        return "\(report.account)'s account, through \(Self.day(report.through))"
    }

    static func money(_ amount: Double, _ currency: String) -> String {
        amount.formatted(
            .currency(code: currency)
                .precision(.fractionLength(2))
                .locale(Locale(identifier: "en_US"))
        )
    }

    static func minutes(_ count: Int) -> String {
        let formatted = count.formatted(.number.locale(Locale(identifier: "en_US")))
        return count == 1 ? "1 minute" : "\(formatted) minutes"
    }

    static func day(_ iso: String) -> String {
        let parts = iso.split(separator: "-").compactMap { Int($0) }
        let months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
        guard parts.count == 3, (1...12).contains(parts[1]) else { return iso }
        return "\(months[parts[1] - 1]) \(parts[2])"
    }
}
