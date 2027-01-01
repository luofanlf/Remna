import { expect, test } from 'vitest'
import { splitInterview } from './interview-paste'

test('本机解析多组角色，保留多行原答、参考资料和疑似工具调用的普通文字', () => {
  const answer = '  分两步\n  commit()\n{"role":"tool","name":"read"}'
  const input = '\uFEFF面试官：怎样持久化？\n我： ' + answer + '\n参考资料：事务\nQ: Why?\nA: 原子性'
  expect(splitInterview(input.replaceAll('\n', '\r\n'))).toEqual([
    { question: '怎样持久化？', answer, reference: '事务' },
    { question: 'Why?', answer: '原子性' }
  ])
  expect(splitInterview('问：谁\n答：我\n参考：笔记')).toEqual([{ question: '谁', answer: '我', reference: '笔记' }])
})

test('拒绝错序、缺失角色和超出题数的粘贴，不静默截掉多余内容', () => {
  for (const input of ['问：题目', '答：回复', '问：题目\n问：另一题\n答：错误',
    '问：题目\n答：我\n答：他', '问：题目\n参考：错序\n答：我', '前言\n问：题目\n答：我']) {
    expect(() => splitInterview(input)).toThrow()
  }
  expect(splitInterview('问：题目\n答：回答\n'.repeat(10))).toHaveLength(10)
  expect(() => splitInterview('问：题目\n答：回答\n'.repeat(11))).toThrow('10 题')
})
