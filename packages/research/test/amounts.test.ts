import { describe, expect, test } from "bun:test"
import { Amounts } from "../src/amounts.js"
import { Integrity } from "../src/integrity.js"

// One amount written two ways (integrity version 9). Each row is a quote, a sentence that cites it, and the figures of
// the sentence that the quote does not back. Every quote is made up.
type Row = readonly [quote: string, sentence: string, refused: readonly string[]]

const read = (quote: string, sentence: string) => {
  const amounts = Amounts.quoted(quote, Integrity.RULES)
  return Integrity.figures(sentence)
    .filter((figure) => !Amounts.backs(sentence, figure, amounts, Integrity.RULES))
    .map((figure) => figure.written)
}
const check = (rows: readonly Row[]) => {
  for (const [quote, sentence, refused] of rows)
    expect([quote, sentence, read(quote, sentence)]).toEqual([quote, sentence, [...refused]])
}

describe("thousand, million and the like", () => {
  test("states the whole amount, and not its digits alone", () =>
    check([
      ["It employed 12 thousand hands.", "It employed 12,000 hands.", []],
      ["It employed 12 thousand hands.", "It employed 12000 hands.", []],
      ["It employed 12 thousand hands.", "It employed 12 thousand hands.", []],
      ["It employed 12 thousand hands.", "It employed 12 hands.", ["12"]],
      ["It employed 12 thousand hands.", "It employed 12 million hands.", ["12"]],
      ["It employed 12 thousand hands.", "It employed 120,000 hands.", ["120,000"]],
      ["It employed 12 thousand hands.", "It employed 12,400 hands.", ["12,400"]],
      ["It spun 1,200,000 yards.", "It spun 1.2 million yards.", []],
      ["It spun 1,234,567 yards.", "It spun 1.2 million yards.", []],
      ["It spun 1,200,000 yards.", "It spun 1.3 million yards.", ["1.3"]],
      ["It spun 1,200,000 yards.", "It spun 1.2 billion yards.", ["1.2"]],
      ["It spun 1,200,000 yards.", "It spun 1.2 yards.", ["1.2"]],
      ["It spun 1.2 million yards.", "It spun 1,200,000 yards.", []],
      ["It cost $2.3 billion.", "It cost $2,300 million.", []],
      ["It cost $2.3 billion.", "It cost $2.3bn.", []],
      ["It cost $2.3 billion.", "It cost $2.3.", ["2.3"]],
      ["It cost 3 hundred thousand francs.", "It cost 300,000 francs.", []],
    ]))

  test("a letter that is a unit too scales money alone", () =>
    check([
      ["The star is at 5000 K.", "The star is at 5 K.", ["5"]],
      ["The star is at 5,000 K.", "The star is at 5K.", ["5"]],
      ["The star is at 5000 K.", "The star is at 5000 K.", []],
      ["The canal is 5,000,000 m long.", "The canal is 5 m long.", ["5"]],
      ["The coil has 5000 Ω.", "The coil has 5 kΩ.", ["5"]],
      ["It weighed 5,000 kg.", "It weighed 5 k.", ["5"]],
      ["It cost $5,000.", "It cost $5K.", []],
      ["It cost $5,000 to $6,000.", "It cost $5K-6K.", []],
      ["It cost $5,000 and $6,000.", "It cost $5k and 6k.", []],
      ["It cost £5,000,000.", "It cost £5m.", []],
      ["It cost 5,000,000 francs.", "It cost 5 mn francs.", []],
      ["It cost $5,000 at 6,000 K.", "It cost $5K at 6 K.", ["6"]],
    ]))

  test("keeps both readings where the scale may be shared or set apart", () =>
    check([
      ["It employed 12 to 15 thousand hands.", "It employed 12,000 to 15,000 hands.", []],
      ["It employed 12 to 15 thousand hands.", "It employed 12 to 15 thousand hands.", []],
      ["It employed 12,000 to 15,000 hands.", "It employed 12-15 thousand hands.", []],
      ["It rose from 12 thousand to 15 thousand.", "It rose from 12 to 15 thousand.", []],
      ["It rose from 12 million to 15 million.", "It rose from 12 in 2019 to 15 million in 2020.", []],
      ["It spun 12 million yards.", "The yards spun, in millions, were 12.", []],
      ["Yards (millions) | 12", "It spun 12 million yards.", []],
      ["It hired 12 hands and spun 15 thousand yards.", "It hired 12,000 hands.", ["12,000"]],
      ["Deaths were 12 per thousand births.", "Deaths were 12,000.", ["12,000"]],
      ["Deaths were 12 per thousand births.", "Deaths were 12 per thousand births.", []],
    ]))
})

describe("decimal commas", () => {
  test("states the decimal, and neither part alone", () =>
    check([
      ["The yield was 16,8 tonnes.", "The yield was 16.8 tonnes.", []],
      ["The yield was 16,8 tonnes.", "The yield was 16,8 tonnes.", []],
      ["The yield was 16,8 tonnes.", "The yield was about 17 tonnes.", []],
      ["The yield was 16,8 tonnes.", "The yield was 16 tonnes.", ["16"]],
      ["The yield was 16,8 tonnes.", "The yield was 8 tonnes.", ["8"]],
      ["The yield was 16,8 tonnes.", "The yield was 168 tonnes.", ["168"]],
      ["It rose by 16,8 %.", "It rose by 16.8%.", []],
      ["The risk was 0,812 (p = 0,03).", "The risk was 0.812 (p = 0.03).", []],
      ["The risk was 0,812.", "The risk was 812.", ["812"]],
      ["It spun 1,2 million yards.", "It spun 1,200,000 yards.", []],
      ["It spun 1.234,5 yards.", "It spun 1,234.5 yards.", []],
      ["It spun 1 234,5 yards.", "It spun 234.5 yards.", ["234.5"]],
      ["The interval was 1,2-3,4.", "The interval was 1.2 to 3.4.", []],
    ]))

  test("leaves a thousands separator and a list alone", () =>
    check([
      ["It employed 16,800 hands.", "It employed 16,800 hands.", []],
      ["It employed 16,800 hands.", "It employed 16.8 hands.", ["16.8"]],
      ["It employed 1,200,000 hands.", "It employed 1.2 hands.", ["1.2"]],
      ["The yield was 16,8 tonnes.", "The yield was 16,800 tonnes.", ["16,800"]],
      ["The counts were 16, 8 and 4.", "The counts were 16.8 and 4.", ["16.8"]],
      ["The counts were 16,8,4.", "The counts were 16.8.", ["16.8"]],
      ["The counts were 16,8,4.", "The counts were 16 and 8.", []],
      ["It fell [16,8].", "It fell by 16.8.", ["16.8"]],
      ["The test gave F(2,45) in all.", "It gave 2.45 in all.", ["2.45"]],
      ["Tables 3,4 list the hands.", "It gave 3.4 in all.", ["3.4"]],
      ["Weeks 4,8 were wet.", "It gave 4.8 in all.", ["4.8"]],
      ["It closed on Aug. 14,1920 for good.", "In all 14 hands left.", []],
      ["In 2019,45 looms stopped.", "It stopped 45 looms.", []],
      ["Of 120,45 patients left.", "Of 120 patients 45 left.", []],
    ]))
})

describe("numbers written as words", () => {
  test("states the number for what it counts", () =>
    check([
      ["The mill employed twelve hands.", "The mill employed 12 hands.", []],
      ["Twelve adult hands left.", "In all 12 hands left.", []],
      ["Twelve of the forty hands left.", "In all 12 of 40 hands left.", []],
      ["It ran a twelve-hour shift.", "It ran a 12-hour shift.", []],
      ["The count was twelve.", "The count was 12.", []],
      ["It cost twelve dollars.", "It cost $12.", []],
      ["Prices rose twelve per cent.", "Prices rose 12%.", []],
      ["One hand left.", "In all 1 hand left.", []],
      ["It employed twenty-five hands.", "It employed 25 people.", []],
      ["It employed three hundred and forty hands.", "It employed 340 people.", []],
      ["It employed twelve thousand hands.", "It employed 12,000 people.", []],
      ["It employed a hundred hands.", "It employed 100 hands.", []],
      ["It employed two hundred and three hundred hands in turn.", "It employed 200 and then 300 hands.", []],
      ["It spun two million three hundred thousand yards.", "It spun 2.3 million yards.", []],
    ]))

  test("a word in ordinary prose backs no figure", () =>
    check([
      ["One of the two mills closed, and no one asked.", "It lost 1 loom and 2 hands.", ["1", "2"]],
      ["The mill employed twelve hands.", "The mill ran 12 looms.", ["12"]],
      ["The mill employed twelve hands and nine looms.", "The mill ran 12 looms.", ["12"]],
      ["The mill employed twelve hands.", "Output rose 12%.", ["12"]],
      ["Prices rose twelve percent.", "The mill employed 12 hands.", ["12"]],
      ["It chose between the two.", "The count was 2.", ["2"]],
      ["Two-thirds of the hands left.", "In all 2 hands left.", ["2"]],
      ["The twenty-first hand left.", "In all 20 hands left.", ["20"]],
      ["Type two hands were kept.", "It kept 2 hands.", ["2"]],
      ["Chapter twelve hands them over.", "It kept 12 hands.", ["12"]],
      ["Half a million hands left.", "In all 1,000,000 hands left.", ["1,000,000"]],
      ["In nineteen eighty-seven hands left.", "In all 87 hands left.", ["87"]],
      ["Hundreds of hands left.", "In all 100 hands left.", ["100"]],
      ["It employed twelve thousand hands.", "It employed 12 hands.", ["12"]],
      ["It employed 12 thousand hands.", "It employed 1,000 hands.", ["1,000"]],
      ["Someone left the stone one.", "In all 1 hand left.", ["1"]],
    ]))
})

test("a sentence gives a claim's figure however either writes it (the check for a withheld fact)", () => {
  const rows: readonly [claim: string, sentence: string, gives: boolean][] = [
    ["It spun 1,200,000 yards.", "It spun 1.2 million yards.", true],
    ["It spun 1.2 million yards.", "It spun 1,200,000 yards.", true],
    ["It employed 12 thousand hands.", "It employed 12,000 hands.", true],
    ["It employed 12 hands.", "It employed twelve hands.", true],
    ["The yield was 16,8 tonnes.", "The yield was 16.8 tonnes.", true],
    ["The yield was 16.84 tonnes.", "The yield was about 17 tonnes.", true],
    ["The yield was 17 tonnes.", "The yield was 16.84 tonnes.", true],
    ["The share was 0.67.", "The share was 67%.", true],
    ["Density reached 107 per vial.", "Density reached 10^7 per vial.", true],
    ["Density reached 10^7 per vial.", "Density reached 10^7 per vial.", true],
    ["The mill kept its hands.", "The mill kept them.", true],
    // None of the claim's figures.
    ["The yield was 16.8 tonnes in 2023.", "The yield was recorded.", false],
    ["The yield was 16.8 tonnes in 2023.", "The 2023 yield was recorded.", false],
    ["The yield was 16.8 tonnes in 2023.", "The yield was recorded in 2 thousand places.", false],
    ["Table 3 puts the yield at 16.8 tonnes.", "The yield was recorded 3 times.", false],
    ["One mill spun 340 yards.", "It names 1 mill.", false],
    ["It spun 1,200,000 yards.", "It spun 1.2 billion yards.", false],
    ["It employed 12 thousand hands.", "It employed hands in 13 towns.", false],
    ["It employed 12 hands.", "It ran twelve looms.", false],
    ["The star is at 5000 K.", "The star is at 5 K.", false],
  ]
  for (const [claim, sentence, gives] of rows)
    expect([claim, sentence, Integrity.gives(sentence, claim)]).toEqual([claim, sentence, gives])
})

test("long runs read in linear time", () => {
  const long = 100_000
  for (const quote of ["1,", "1 111 ", "12 to ", "one ", "one hundred and ", "one-", "a ", "1.111", "in 2019 "]) {
    const text = quote.repeat(long / quote.length)
    const started = performance.now()
    Amounts.quoted(text, Integrity.RULES)
    expect([quote, performance.now() - started < 1_000]).toEqual([quote, true])
  }
})
