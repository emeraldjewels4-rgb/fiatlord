Imports System
Imports System.Collections.Generic
Imports System.Globalization
Imports System.IO
Imports System.Security
Imports System.Text

Module Runner

    Private Const MaxStack As Integer = 4096
    Private Const MaxFrames As Integer = 256
    Private Const MaxSlots As Integer = 65536
    Private Const MaxSteps As Integer = 16000000

    Private Class Frame
        Public Pc As Integer
        Public Slots As New List(Of Object)()
    End Class

    Public Function MainFor(args As String()) As Integer
        If args.Length <> 1 Then
            Console.Error.WriteLine("usage: fusion-bytecode <file>")
            Return 2
        End If

        Try
            Run(File.ReadAllBytes(args(0)))
            Return 0
        Catch error_ As Exception When TypeOf error_ Is IOException OrElse
            TypeOf error_ Is InvalidDataException OrElse
            TypeOf error_ Is ArgumentException OrElse
            TypeOf error_ Is NotSupportedException OrElse
            TypeOf error_ Is UnauthorizedAccessException OrElse
            TypeOf error_ Is SecurityException OrElse
            TypeOf error_ Is OverflowException
            Dim message As String
            If TypeOf error_ Is OverflowException Then
                message = "signed int32 overflow"
            ElseIf TypeOf error_ Is EndOfStreamException Then
                message = "truncated bytecode"
            Else
                message = error_.Message
            End If
            Console.Error.WriteLine("fusion-bytecode: " & message)
            Return 1
        End Try
    End Function

    Private Sub Run(data As Byte())
        If data.Length < 4 Then
            Throw New InvalidDataException("truncated bytecode")
        End If

        Dim legacy As Boolean = data(0) = AscW("F"c) AndAlso data(1) = AscW("U"c) AndAlso data(2) = AscW("S"c) AndAlso data(3) = AscW("1"c)
        Dim modern As Boolean = data(0) = AscW("F"c) AndAlso data(1) = AscW("U"c) AndAlso data(2) = AscW("S"c) AndAlso data(3) = AscW("2"c)
        If Not legacy AndAlso Not modern Then
            Throw New InvalidDataException("invalid FUS2 header")
        End If

        Dim codeStart As Integer = 4
        Dim jumpBase As Integer = 4
        Dim lineOffsets As New List(Of UInteger)()
        Dim lineValues As New List(Of UInteger)()

        If modern Then
            If data.Length < 9 Then
                Throw New InvalidDataException("truncated bytecode")
            End If
            If data(4) <> 1 Then
                Throw New InvalidDataException("unsupported FUS2 version")
            End If
            Dim count As Integer = CInt(ReadU32(data, 5))
            Dim start As Long = 9L + CLng(count) * 8
            If start > data.Length Then
                Throw New InvalidDataException("truncated line table")
            End If
            codeStart = CInt(start)
            For index As Integer = 0 To count - 1
                lineOffsets.Add(ReadU32(data, 9 + index * 8))
                lineValues.Add(ReadU32(data, 13 + index * 8))
            Next
            jumpBase = 0
        End If

        Dim codeLength As Integer = data.Length - codeStart
        Dim position As Integer = 0
        Dim current As Integer = 0
        Dim steps As Integer = 0
        Dim stack As New List(Of Object)()
        Dim frames As New List(Of Frame)()
        frames.Add(New Frame())

        Dim LineFor As Func(Of Integer, Integer) = Function(offset As Integer) As Integer
            Dim found As Integer = -1
            For index As Integer = 0 To lineOffsets.Count - 1
                If lineOffsets(index) > CUInt(offset) Then
                    Exit For
                End If
                found = CInt(lineValues(index))
            Next
            Return found
        End Function

        Dim Fail As Action(Of String) = Sub(message As String)
            Dim line As Integer = LineFor(current)
            If line < 0 Then
                Throw New InvalidDataException(message)
            Else
                Throw New InvalidDataException("line " & line.ToString() & ": " & message)
            End If
        End Sub

        Dim Pop As Func(Of Object) = Function() As Object
            If stack.Count = 0 Then
                Fail("stack underflow")
            End If
            Dim value As Object = stack(stack.Count - 1)
            stack.RemoveAt(stack.Count - 1)
            Return value
        End Function

        Dim Push As Action(Of Object) = Sub(value As Object)
            If stack.Count >= MaxStack Then
                Fail("stack overflow")
            End If
            stack.Add(value)
        End Sub

        Dim IsInt As Func(Of Object, Boolean) = Function(value As Object) As Boolean
            Return TypeOf value Is Integer
        End Function

        Dim IsString As Func(Of Object, Boolean) = Function(value As Object) As Boolean
            Return TypeOf value Is String
        End Function

        Dim Truthy As Func(Of Object, Boolean) = Function(value As Object) As Boolean
            If TypeOf value Is Integer Then
                Return CInt(value) <> 0
            End If
            If TypeOf value Is String Then
                Return DirectCast(value, String).Length > 0
            End If
            If TypeOf value Is List(Of Object) Then
                Return DirectCast(value, List(Of Object)).Count > 0
            End If
            If TypeOf value Is List(Of KeyValuePair(Of String, Object)) Then
                Return DirectCast(value, List(Of KeyValuePair(Of String, Object))).Count > 0
            End If
            Return False
        End Function

        Dim Text As Func(Of Object, String) = Nothing
        Text = Function(value As Object) As String
            If TypeOf value Is Integer Then
                Return CInt(value).ToString(CultureInfo.InvariantCulture)
            End If
            If TypeOf value Is String Then
                Return DirectCast(value, String)
            End If
            If TypeOf value Is List(Of Object) Then
                Dim list As List(Of Object) = DirectCast(value, List(Of Object))
                Dim parts As New List(Of String)()
                For Each item In list
                    parts.Add(Text(item))
                Next
                Return "[" & String.Join(", ", parts) & "]"
            End If
            If TypeOf value Is List(Of KeyValuePair(Of String, Object)) Then
                Dim dict As List(Of KeyValuePair(Of String, Object)) = DirectCast(value, List(Of KeyValuePair(Of String, Object)))
                Dim parts As New List(Of String)()
                For Each kv In dict
                    parts.Add(Chr(34) & kv.Key & Chr(34) & ": " & Text(kv.Value))
                Next
                Return "{" & String.Join(", ", parts) & "}"
            End If
            Return If(value Is Nothing, "", value.ToString())
        End Function

        Dim TypeName As Func(Of Object, String) = Function(value As Object) As String
            If TypeOf value Is Integer Then Return "int"
            If TypeOf value Is String Then Return "string"
            If TypeOf value Is List(Of Object) Then Return "array"
            If TypeOf value Is List(Of KeyValuePair(Of String, Object)) Then Return "object"
            Return "unknown"
        End Function

        Dim DeepEqual As Func(Of Object, Object, Boolean) = Nothing
        DeepEqual = Function(a As Object, b As Object) As Boolean
            If TypeOf a Is Integer AndAlso TypeOf b Is Integer Then
                Return CInt(a) = CInt(b)
            End If
            If TypeOf a Is String AndAlso TypeOf b Is String Then
                Return DirectCast(a, String) = DirectCast(b, String)
            End If
            If TypeOf a Is List(Of Object) AndAlso TypeOf b Is List(Of Object) Then
                Dim la As List(Of Object) = DirectCast(a, List(Of Object))
                Dim lb As List(Of Object) = DirectCast(b, List(Of Object))
                If la.Count <> lb.Count Then Return False
                For i As Integer = 0 To la.Count - 1
                    If Not DeepEqual(la(i), lb(i)) Then Return False
                Next
                Return True
            End If
            If TypeOf a Is List(Of KeyValuePair(Of String, Object)) AndAlso TypeOf b Is List(Of KeyValuePair(Of String, Object)) Then
                Dim da As List(Of KeyValuePair(Of String, Object)) = DirectCast(a, List(Of KeyValuePair(Of String, Object)))
                Dim db As List(Of KeyValuePair(Of String, Object)) = DirectCast(b, List(Of KeyValuePair(Of String, Object)))
                If da.Count <> db.Count Then Return False
                For i As Integer = 0 To da.Count - 1
                    Dim found As Boolean = False
                    For Each kv In db
                        If kv.Key = da(i).Key Then
                            If Not DeepEqual(da(i).Value, kv.Value) Then Return False
                            found = True
                            Exit For
                        End If
                    Next
                    If Not found Then Return False
                Next
                Return True
            End If
            Return False
        End Function

        Dim Slots As Func(Of List(Of Object)) = Function() As List(Of Object)
            Return frames(frames.Count - 1).Slots
        End Function

        Dim CallFunc As Action(Of Integer, Integer) = Nothing
        CallFunc = Sub(target As Integer, argc As Integer)
            If target < 0 OrElse target >= codeLength Then
                Fail("call target is outside the bytecode")
            End If
            If frames.Count >= MaxFrames Then
                Fail("call stack overflow")
            End If
            Dim args As New List(Of Object)(argc)
            For index As Integer = 0 To argc - 1
                args.Add(Pop())
            Next
            args.Reverse()
            frames(frames.Count - 1).Pc = position
            Dim newFrame As New Frame()
            newFrame.Pc = target
            newFrame.Slots = args
            frames.Add(newFrame)
            position = target
        End Sub

        Dim ReadU16 As Func(Of Integer) = Function() As Integer
            If position + 2 > codeLength Then
                Fail("truncated bytecode")
            End If
            Dim value As Integer = data(codeStart + position) Or (data(codeStart + position + 1) << 8)
            position += 2
            Return value
        End Function

        Dim ReadI32 As Func(Of Integer) = Function() As Integer
            If position + 4 > codeLength Then
                Fail("truncated bytecode")
            End If
            Dim value As Integer = data(codeStart + position) Or
                (data(codeStart + position + 1) << 8) Or
                (data(codeStart + position + 2) << 16) Or
                (data(codeStart + position + 3) << 24)
            position += 4
            Return value
        End Function

        Dim Checked As Func(Of Long, Integer) = Function(value As Long) As Integer
            If value < Integer.MinValue OrElse value > Integer.MaxValue Then
                Fail("signed int32 overflow")
            End If
            Return CInt(value)
        End Function

        ' Main execution loop
        While True
            If steps > MaxSteps Then
                Fail("instruction limit exceeded")
            End If
            steps += 1
            If position >= codeLength Then
                Fail("missing HALT")
            End If
            current = position
            Dim opcode As Integer = data(codeStart + position)
            position += 1

            Select Case opcode
                Case 0 ' HALT
                    If frames.Count <> 1 Then
                        Fail("HALT inside a function")
                    End If
                    If legacy AndAlso position <> codeLength Then
                        Fail("trailing bytes after HALT")
                    End If
                    If stack.Count <> 0 Then
                        Fail("nonempty stack at HALT")
                    End If
                    Return
                Case 1 ' PUSH_I32
                    Push(ReadI32())
                Case 2 ' ADD
                    Dim right As Object = Pop()
                    Dim left As Object = Pop()
                    If IsInt(left) AndAlso IsInt(right) Then
                        Push(Checked(CLng(CInt(left)) + CLng(CInt(right))))
                    ElseIf TypeOf left Is String AndAlso TypeOf right Is String Then
                        Push(DirectCast(left, String) & DirectCast(right, String))
                    Else
                        Fail("cannot add " & TypeName(left) & " and " & TypeName(right))
                    End If
                Case 3 ' SUB
                    Dim right3 As Object = Pop()
                    Dim left3 As Object = Pop()
                    If Not IsInt(left3) OrElse Not IsInt(right3) Then
                        Fail("'-' needs two integers")
                    End If
                    Push(Checked(CLng(CInt(left3)) - CLng(CInt(right3))))
                Case 4 ' MUL
                    Dim right4 As Object = Pop()
                    Dim left4 As Object = Pop()
                    If Not IsInt(left4) OrElse Not IsInt(right4) Then
                        Fail("'*' needs two integers")
                    End If
                    Push(Checked(CLng(CInt(left4)) * CLng(CInt(right4))))
                Case 5 ' PRINT
                    Console.WriteLine(Text(Pop()))
                Case 6 ' LOAD_U16
                    Dim slot6 As Integer = ReadU16()
                    Dim currentSlots6 As List(Of Object) = Slots()
                    If slot6 >= currentSlots6.Count Then
                        Fail("slot does not exist")
                    End If
                    Push(currentSlots6(slot6))
                Case 7 ' STORE_U16
                    Dim slot7 As Integer = ReadU16()
                    Dim currentSlots7 As List(Of Object) = Slots()
                    If slot7 > currentSlots7.Count Then
                        Fail("slots must be contiguous")
                    End If
                    Dim value7 As Object = Pop()
                    If slot7 = currentSlots7.Count Then
                        If currentSlots7.Count >= MaxSlots Then
                            Fail("too many slots")
                        End If
                        currentSlots7.Add(value7)
                    Else
                        currentSlots7(slot7) = value7
                    End If
                Case 8, 9, 10 ' JMP, JZ, JNZ
                    Dim target8 As Integer = ReadI32() - jumpBase
                    If target8 < 0 OrElse target8 >= codeLength Then
                        Fail("jump target is outside the bytecode")
                    End If
                    Dim take As Boolean = (opcode = 8) OrElse
                        (opcode = 9 AndAlso Not Truthy(Pop())) OrElse
                        (opcode = 10 AndAlso Truthy(Pop()))
                    If take Then
                        position = target8
                    End If

                Case 11, 12, 13, 14, 15, 16 ' EQ, NE, LT, LE, GT, GE
                    Dim right11 As Object = Pop()
                    Dim left11 As Object = Pop()
                    Dim result11 As Boolean
                    If opcode = 11 Then
                        result11 = DeepEqual(left11, right11)
                    ElseIf opcode = 12 Then
                        result11 = Not DeepEqual(left11, right11)
                    Else
                        If IsInt(left11) <> IsInt(right11) Then
                            Fail("cannot compare " & TypeName(left11) & " and " & TypeName(right11))
                        End If
                        If IsInt(left11) Then
                            Dim a11 As Integer = CInt(left11)
                            Dim b11 As Integer = CInt(right11)
                            result11 = If(opcode = 13, a11 < b11, If(opcode = 14, a11 <= b11, If(opcode = 15, a11 > b11, a11 >= b11)))
                        Else
                            Dim aStr As String = DirectCast(left11, String)
                            Dim bStr As String = DirectCast(right11, String)
                            Dim cmp As Integer = String.CompareOrdinal(aStr, bStr)
                            result11 = If(opcode = 13, cmp < 0, If(opcode = 14, cmp <= 0, If(opcode = 15, cmp > 0, cmp >= 0)))
                        End If
                    End If
                    Push(If(result11, 1, 0))
                Case 17 ' NOT
                    Push(If(Truthy(Pop()), 0, 1))
                Case 18 ' DUP
                    If stack.Count = 0 Then
                        Fail("stack underflow")
                    End If
                    Push(stack(stack.Count - 1))
                Case 19 ' POP
                    Pop()
                Case 20 ' CALL
                    Dim target20 As Integer = ReadI32()
                    If position >= codeLength Then
                        Fail("truncated bytecode")
                    End If
                    Dim argc20 As Integer = data(codeStart + position)
                    position += 1
                    CallFunc(target20, argc20)
                Case 21 ' RET
                    Dim value21 As Object = Pop()
                    If frames.Count = 1 Then
                        Fail("RET outside a function")
                    End If
                    frames.RemoveAt(frames.Count - 1)
                    position = frames(frames.Count - 1).Pc
                    Push(value21)
                Case 22 ' CALL_INDIRECT
                    If position >= codeLength Then
                        Fail("truncated bytecode")
                    End If
                    Dim argc22 As Integer = data(codeStart + position)
                    position += 1
                    Dim target22 As Object = Pop()
                    If Not IsInt(target22) OrElse CInt(target22) >= 0 Then
                        Fail("call target must be a function reference")
                    End If
                    CallFunc(CInt(-(CLng(CInt(target22))) - 1), argc22)
                Case 23 ' PUSH_STR
                    Dim length23 As Integer = ReadU16()
                    If position + length23 > codeLength Then
                        Fail("truncated string literal")
                    End If
                    Try
                        Push(New UTF8Encoding(False, True).GetString(data, codeStart + position, length23))
                    Catch ex As DecoderFallbackException
                        Fail("string literal is not valid UTF-8")
                    End Try
                    position += length23

                Case 24 ' CONCAT
                    Dim right24 As Object = Pop()
                    Dim left24 As Object = Pop()
                    Push(Text(left24) & Text(right24))
                Case 25 ' ABS
                    Dim value25 As Object = Pop()
                    If Not IsInt(value25) Then
                        Fail("abs needs an integer")
                    End If
                    Dim number25 As Integer = CInt(value25)
                    If number25 = Integer.MinValue Then
                        Fail("signed int32 overflow")
                    End If
                    Push(If(number25 < 0, -number25, number25))
                Case 26, 27 ' MIN, MAX
                    Dim right26 As Object = Pop()
                    Dim left26 As Object = Pop()
                    If Not IsInt(left26) OrElse Not IsInt(right26) Then
                        Fail(If(opcode = 26, "min needs two integers", "max needs two integers"))
                    End If
                    Dim a26 As Integer = CInt(left26)
                    Dim b26 As Integer = CInt(right26)
                    Push(If(opcode = 26, If(a26 <= b26, a26, b26), If(a26 >= b26, a26, b26)))
                Case 28 ' STR_LEN
                    Dim value28 As Object = Pop()
                    If Not IsString(value28) Then Fail("len needs a string")
                    Push(DirectCast(value28, String).Length)
                Case 29 ' STR_AT
                    Dim index29 As Object = Pop()
                    Dim value29 As Object = Pop()
                    If Not IsInt(index29) OrElse Not IsString(value29) Then Fail("index needs an integer and a string")
                    Dim s29 As String = DirectCast(value29, String)
                    Dim i29 As Integer = CInt(index29)
                    If i29 < 0 OrElse i29 >= s29.Length Then Fail("index out of range")
                    Push(s29.Substring(i29, 1))
                Case 30 ' STR_SLICE
                    Dim end30 As Object = Pop()
                    Dim start30 As Object = Pop()
                    Dim value30 As Object = Pop()
                    If Not IsInt(start30) OrElse Not IsInt(end30) OrElse Not IsString(value30) Then Fail("slice needs two integers and a string")
                    Dim s30 As String = DirectCast(value30, String)
                    Dim a30 As Integer = CInt(start30)
                    Dim b30 As Integer = CInt(end30)
                    If a30 < 0 OrElse b30 > s30.Length OrElse a30 > b30 Then Fail("slice out of range")
                    Push(s30.Substring(a30, b30 - a30))
                Case 31 ' INT_TO_STR
                    Dim value31 As Object = Pop()
                    If Not IsInt(value31) Then Fail("str needs an integer")
                    Push(CInt(value31).ToString(CultureInfo.InvariantCulture))
                Case 32 ' STR_TO_INT
                    Dim value32 As Object = Pop()
                    If Not IsString(value32) Then Fail("int needs a string")
                    Dim str32 As String = DirectCast(value32, String)
                    Dim trimmed32 As String = str32.Trim()
                    Dim result32 As Integer = 0
                    Dim neg32 As Boolean = False
                    Dim pos32 As Integer = 0
                    If pos32 < trimmed32.Length AndAlso (trimmed32(pos32) = "+"c OrElse trimmed32(pos32) = "-"c) Then
                        If trimmed32(pos32) = "-"c Then neg32 = True
                        pos32 += 1
                    End If
                    Dim any32 As Boolean = False
                    While pos32 < trimmed32.Length AndAlso Char.IsDigit(trimmed32(pos32))
                        result32 = result32 * 10 + (AscW(trimmed32(pos32)) - AscW("0"c))
                        any32 = True
                        pos32 += 1
                    End While
                    If Not any32 Then Fail("invalid integer")
                    If neg32 Then result32 = -result32
                    Push(result32)
                Case 33 ' NEW_ARRAY
                    Dim count33 As Integer = ReadU16()
                    Dim items33 As New List(Of Object)(count33)
                    For i As Integer = 0 To count33 - 1
                        items33.Insert(0, Pop())
                    Next
                    Push(items33)
                Case 34 ' NEW_OBJECT
                    Dim count34 As Integer = ReadU16()
                    Dim tmp34 As New List(Of KeyValuePair(Of String, Object))(count34)
                    For i As Integer = 0 To count34 - 1
                        Dim val34 As Object = Pop()
                        Dim key34 As Object = Pop()
                        If Not IsString(key34) Then Fail("object key must be a string")
                        tmp34.Add(New KeyValuePair(Of String, Object)(DirectCast(key34, String), val34))
                    Next
                    tmp34.Reverse()
                    Dim pairs34 As New List(Of KeyValuePair(Of String, Object))(count34)
                    For Each kv In tmp34
                        pairs34.Add(kv)
                    Next
                    Push(pairs34)
                Case 35 ' INDEX_GET
                    Dim key35 As Object = Pop()
                    Dim obj35 As Object = Pop()
                    If TypeOf obj35 Is String Then
                        Dim s35 As String = DirectCast(obj35, String)
                        If Not IsInt(key35) Then Fail("string index needs integer in range")
                        Dim i35 As Integer = CInt(key35)
                        If i35 < 0 OrElse i35 >= s35.Length Then Fail("string index needs integer in range")
                        Push(s35.Substring(i35, 1))
                    ElseIf TypeOf obj35 Is List(Of Object) Then
                        Dim list35 As List(Of Object) = DirectCast(obj35, List(Of Object))
                        If Not IsInt(key35) Then Fail("array index needs integer in range")
                        Dim i35b As Integer = CInt(key35)
                        If i35b < 0 OrElse i35b >= list35.Count Then Fail("array index needs integer in range")
                        Push(list35(i35b))
                    ElseIf TypeOf obj35 Is List(Of KeyValuePair(Of String, Object)) Then
                        Dim dict35 As List(Of KeyValuePair(Of String, Object)) = DirectCast(obj35, List(Of KeyValuePair(Of String, Object)))
                        If Not IsString(key35) Then Fail("object key must be a string")
                        Dim found35 As Boolean = False
                        For Each kv In dict35
                            If kv.Key = DirectCast(key35, String) Then
                                Push(kv.Value)
                                found35 = True
                                Exit For
                            End If
                        Next
                        If Not found35 Then Fail("key not found")
                    Else
                        Fail("index-get needs a string, array, or object")
                    End If
                Case 36 ' INDEX_SET
                    Dim val36 As Object = Pop()
                    Dim key36 As Object = Pop()
                    Dim obj36 As Object = Pop()
                    If TypeOf obj36 Is String Then
                        Fail("string index assignment is not supported")
                    ElseIf TypeOf obj36 Is List(Of Object) Then
                        Dim list36 As List(Of Object) = DirectCast(obj36, List(Of Object))
                        If Not IsInt(key36) Then Fail("array index needs integer in range")
                        Dim i36 As Integer = CInt(key36)
                        If i36 < 0 OrElse i36 >= list36.Count Then Fail("array index needs integer in range")
                        list36(i36) = val36
                        Push(val36)
                    ElseIf TypeOf obj36 Is List(Of KeyValuePair(Of String, Object)) Then
                        Dim dict36 As List(Of KeyValuePair(Of String, Object)) = DirectCast(obj36, List(Of KeyValuePair(Of String, Object)))
                        If Not IsString(key36) Then Fail("object key must be a string")
                        Dim found36 As Boolean = False
                        For i As Integer = 0 To dict36.Count - 1
                            If dict36(i).Key = DirectCast(key36, String) Then
                                dict36(i) = New KeyValuePair(Of String, Object)(DirectCast(key36, String), val36)
                                found36 = True
                                Exit For
                            End If
                        Next
                        If Not found36 Then
                            dict36.Add(New KeyValuePair(Of String, Object)(DirectCast(key36, String), val36))
                        End If
                        Push(val36)
                    Else
                        Fail("index-set needs a list or object")
                    End If
                Case 37 ' LEN
                    Dim obj37 As Object = Pop()
                    If TypeOf obj37 Is String Then
                        Push(DirectCast(obj37, String).Length)
                    ElseIf TypeOf obj37 Is List(Of Object) Then
                        Push(DirectCast(obj37, List(Of Object)).Count)
                    ElseIf TypeOf obj37 Is List(Of KeyValuePair(Of String, Object)) Then
                        Push(DirectCast(obj37, List(Of KeyValuePair(Of String, Object))).Count)
                    Else
                        Fail("len needs a string, array, or object")
                    End If
                Case 38 ' LOAD_GLOBAL
                    Dim slot38 As Integer = ReadU16()
                    Dim globalSlots38 As List(Of Object) = frames(0).Slots
                    If slot38 >= globalSlots38.Count Then Fail("global slot does not exist")
                    Push(globalSlots38(slot38))
                Case 39 ' STORE_GLOBAL
                    Dim slot39 As Integer = ReadU16()
                    Dim value39 As Object = Pop()
                    Dim globalSlots39 As List(Of Object) = frames(0).Slots
                    If slot39 > globalSlots39.Count Then Fail("global slots must be contiguous")
                    If slot39 = globalSlots39.Count Then
                        globalSlots39.Add(value39)
                    Else
                        globalSlots39(slot39) = value39
                    End If
                Case 40 ' INPUT
                    Dim prompt40 As String = Text(Pop())
                    If Not String.IsNullOrEmpty(prompt40) Then
                        Console.Write(prompt40)
                        Console.Out.Flush()
                    End If
                    Dim line40 As String
                    Try
                        line40 = Console.In.ReadLine()
                    Catch
                        line40 = Nothing
                    End Try
                    If line40 Is Nothing Then line40 = ""
                    Push(line40)
                Case Else
                    Fail("unknown opcode")
            End Select
        End While
    End Sub

    Private Function ReadU32(data As Byte(), position As Integer) As UInteger
        If position + 4 > data.Length Then
            Throw New InvalidDataException("truncated bytecode")
        End If
        Return CUInt(data(position)) Or
            (CUInt(data(position + 1)) << 8) Or
            (CUInt(data(position + 2)) << 16) Or
            (CUInt(data(position + 3)) << 24)
    End Function

End Module
